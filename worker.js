const WORDS_BASE_URL = "https://s-typing.f5.si/words";
const WORD_LIST_TTL_MS = 3600000;
const rawWordLists = {};

async function fetchRawWordList(key){
  const cached = rawWordLists[key];
  if(cached && Date.now() - cached.at < WORD_LIST_TTL_MS) return cached.list;
  try{
    const res = await fetch(`${WORDS_BASE_URL}/${key}.json`, { cf: { cacheTtl: 3600, cacheEverything: true } });
    if(!res.ok) throw new Error("fetch failed");
    const list = await res.json();
    rawWordLists[key] = { list, at: Date.now() };
    return list;
  }catch(e){
    if(cached) return cached.list;
    throw e;
  }
}

async function fetchWordList(mode, level){
  const cacheKey = `${mode}-${level}`;
  try{
    return await fetchRawWordList(cacheKey);
  }catch(e){
    if(cacheKey !== "hiragana-beginner"){
      return fetchWordList("hiragana", "beginner");
    }
    return ["あいさつ"];
  }
}

async function pickDeck(mode, level){
  const pool = await fetchWordList(mode, level);
  const deck = [];
  for(let i = 0; i < 60; i++){
    deck.push(pool[Math.floor(Math.random() * pool.length)]);
  }
  return deck;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LOBBY_SEARCH_MS = 70000;

const MATCH_MAX_MESSAGE_LENGTH = 256;
const MATCH_CHAT_COUNT = 6;
const MATCH_CHAT_MIN_GAP_MS = 800;
const MATCH_CHAT_MAX = 20;
const MATCH_READY_FALLBACK_MS = 8000;
const MATCH_SELECT_SECONDS = 15;
const PLAY_RECORD_TYPES = ["solo", "online", "friend", "ghost"];
const PLAY_RECORD_RESULTS = ["win", "lose", "draw"];

const AVATAR_LIMITS = [3, 6, 10, 11, 8, 4, 7, 5, 13, 8, 10];

function sanitizeAvatar(raw){
  if(typeof raw !== "string" || raw.length > 40) return "";
  const parts = raw.split(".");
  if(parts.length !== AVATAR_LIMITS.length) return "";
  const out = [];
  for(let i = 0; i < parts.length; i++){
    if(!/^[0-9]{1,2}$/.test(parts[i])) return "";
    const n = Number(parts[i]);
    if(n >= AVATAR_LIMITS[i]) return "";
    out.push(n);
  }
  return out.join(".");
}

const TITLE_COUNT = 103;
const KEY_STATS_PAIR_MAX = 150;
const TITLE_COUNTER_MAX = 100;
const TITLE_COUNTER_CAP = 100000000;

function sanitizeTitleId(raw){
  if(typeof raw !== "string" && typeof raw !== "number") return "";
  const text = String(raw);
  if(!/^[0-9]{1,3}$/.test(text)) return "";
  const n = Number(text);
  return n < TITLE_COUNT ? String(n) : "";
}

function isValidModeLevel(mode, level){
  return RANKING_MODES.includes(mode) && RANKING_LEVELS.includes(level);
}

const EVENT_CACHE_TTL_MS = 15000;
let eventCache = null;

async function getEventSettings(env){
  if(!env.EVENT_SETTINGS) return { enabled: false, month: "", combos: [], notice: "" };
  if(eventCache && Date.now() - eventCache.at < EVENT_CACHE_TTL_MS) return eventCache.data;
  const stub = env.EVENT_SETTINGS.get(env.EVENT_SETTINGS.idFromName("global"));
  const res = await stub.fetch(new Request("https://internal/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "get" })
  }));
  const data = await res.json();
  eventCache = { data, at: Date.now() };
  return data;
}

export class Lobby {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.waiting = null;
  }

  async fetch(request){
    if(request.headers.get("Upgrade") !== "websocket"){
      return new Response("expected websocket", { status: 426 });
    }
    const url = new URL(request.url);
    const mode = url.searchParams.get("mode") || "hiragana";
    const level = url.searchParams.get("level") || "beginner";
    if(!isValidModeLevel(mode, level)){
      return new Response("bad request", { status: 400 });
    }
    const name = String(url.searchParams.get("name") || "GUEST").trim().slice(0, 6) || "GUEST";
    const avatar = sanitizeAvatar(url.searchParams.get("avatar"));
    const title = sanitizeTitleId(url.searchParams.get("title"));
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.handleSocket(server, mode, level, name, avatar, title);
    return new Response(null, { status: 101, webSocket: client });
  }

  handleSocket(ws, mode, level, name, avatar, title){
    if(this.waiting){
      const partner = this.waiting;
      this.waiting = null;
      clearTimeout(partner.timeoutId);
      const matchId = crypto.randomUUID();
      try{
        partner.ws.send(JSON.stringify({ type: "matched", matchId, role: "p1", opponentName: name, opponentAvatar: avatar, opponentTitle: title }));
        partner.ws.close(1000, "matched");
      }catch(e){}
      ws.send(JSON.stringify({ type: "matched", matchId, role: "p2", opponentName: partner.name, opponentAvatar: partner.avatar, opponentTitle: partner.title }));
      ws.close(1000, "matched");
      return;
    }

    const entry = { ws, mode, level, name, avatar, title, timeoutId: null };
    entry.timeoutId = setTimeout(() => {
      if(this.waiting === entry){
        this.waiting = null;
        try{
          ws.send(JSON.stringify({ type: "timeout" }));
          ws.close(1000, "timeout");
        }catch(e){}
      }
    }, LOBBY_SEARCH_MS);
    this.waiting = entry;
    try{
      ws.send(JSON.stringify({ type: "searching", seconds: Math.round(LOBBY_SEARCH_MS / 1000) }));
    }catch(e){}

    ws.addEventListener("close", () => {
      if(this.waiting === entry){
        clearTimeout(entry.timeoutId);
        this.waiting = null;
      }
    });
  }
}

const FRIEND_ROOM_TTL_MS = 600000;
const NEARBY_LIST_MAX = 20;

function networkKeyFromRequest(request){
  const raw = (request.headers.get("CF-Connecting-IP") || "").trim();
  if(!raw) return "";
  if(!raw.includes(":")) return raw;
  const halves = raw.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length > 1 ? Array(Math.max(0, 8 - head.length - tail.length)).fill("0") : [];
  const groups = head.concat(fill, tail);
  return groups.slice(0, 4).map(g => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}

async function hashNetworkKey(key){
  if(!key) return "";
  const data = new TextEncoder().encode(`friend-nearby|${key}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

export class FriendRoom {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.host = null;
    this.guests = [];
    this.lastSize = 0;
    this.expiresAt = null;
    this.closed = false;
    this.matched = false;
    this.code = null;
    this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get("room");
      if(stored){
        this.expiresAt = stored.expiresAt;
        this.closed = stored.closed;
        this.matched = stored.matched === true;
        this.code = stored.code || null;
        this.lastSize = stored.lastSize || 0;
      }
    });
  }

  async persist(){
    await this.state.storage.put("room", { expiresAt: this.expiresAt, closed: this.closed, matched: this.matched, code: this.code, lastSize: this.lastSize });
  }

  async registerCode(mode, level, listing){
    if(!this.code || !this.env.FRIEND_REGISTRY) return;
    const regId = this.env.FRIEND_REGISTRY.idFromName("global");
    const regStub = this.env.FRIEND_REGISTRY.get(regId);
    try{
      await regStub.fetch(new Request("https://internal/registry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register", code: this.code, expiresAt: this.expiresAt, mode, level, ...(listing || {}) })
      }));
    }catch(e){}
  }

  async unregisterCode(){
    if(!this.code || !this.env.FRIEND_REGISTRY) return;
    const regId = this.env.FRIEND_REGISTRY.idFromName("global");
    const regStub = this.env.FRIEND_REGISTRY.get(regId);
    try{
      await regStub.fetch(new Request("https://internal/registry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unregister", code: this.code })
      }));
    }catch(e){}
  }

  members(){
    return (this.host ? [this.host] : []).concat(this.guests);
  }

  dropAll(type){
    for(const m of this.members()){
      try{
        if(type) m.ws.send(JSON.stringify({ type }));
        m.ws.close(1000, type || "closed");
      }catch(e){}
    }
    this.host = null;
    this.guests = [];
  }

  sendRoster(){
    const list = this.members();
    const players = list.map(m => ({ name: m.name }));
    for(const m of list){
      try{ m.ws.send(JSON.stringify({ type: "roster", players })); }catch(e){}
    }
  }

  async forceClose(){
    this.closed = true;
    await this.persist();
    this.dropAll(null);
    await this.unregisterCode();
  }

  async fetch(request){
    const url = new URL(request.url);

    if(request.method === "POST"){
      if(url.hostname !== "internal"){
        return new Response("forbidden", { status: 403 });
      }
      let body = {};
      try{
        body = await request.json();
      }catch(e){
        body = {};
      }
      if(body.action === "close"){
        await this.forceClose();
        return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
      }
      if(body.action === "status"){
        const alive = !!this.host && this.guests.length < 3 && !this.matched && !this.closed && this.expiresAt !== null && Date.now() < this.expiresAt;
        return new Response(JSON.stringify({ alive }), { headers: corsHeaders() });
      }
      return new Response("bad request", { status: 400 });
    }

    if(url.searchParams.get("leave") === "1"){
      const leaveRole = url.searchParams.get("role");
      if(this.matched && !this.closed && (leaveRole === "host" || (leaveRole === "guest" && this.lastSize <= 2))){
        this.closed = true;
        await this.persist();
        await this.unregisterCode();
        this.dropAll("left");
      }
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }
    if(request.headers.get("Upgrade") !== "websocket"){
      return new Response("expected websocket", { status: 426 });
    }
    const role = url.searchParams.get("role");
    if(role !== "host" && role !== "guest"){
      return new Response("bad request", { status: 400 });
    }

    const code = url.pathname.split("/")[2];
    const mode = url.searchParams.get("mode") || "hiragana";
    const level = url.searchParams.get("level") || "beginner";
    if(!isValidModeLevel(mode, level)){
      return new Response("bad request", { status: 400 });
    }

    const name = String(url.searchParams.get("name") || "GUEST").trim().slice(0, 6) || "GUEST";
    const avatar = sanitizeAvatar(url.searchParams.get("avatar"));
    const title = sanitizeTitleId(url.searchParams.get("title"));

    if(this.expiresAt === null){
      if(role === "guest"){
        return new Response("room not found", { status: 404 });
      }
      this.code = code;
      this.expiresAt = Date.now() + FRIEND_ROOM_TTL_MS;
      await this.persist();
      await this.state.storage.setAlarm(this.expiresAt);
      let listing = null;
      if(url.searchParams.get("nearby") === "1"){
        const ipHash = await hashNetworkKey(networkKeyFromRequest(request));
        if(ipHash) listing = { ipHash, name, avatar, title };
      }
      await this.registerCode(mode, level, listing);
    }
    if(this.closed || Date.now() >= this.expiresAt){
      return new Response("expired", { status: 410 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.handleSocket(server, role, mode, level, name, avatar, title);
    return new Response(null, { status: 101, webSocket: client });
  }

  handleSocket(ws, role, mode, level, name, avatar, title){
    const entry = { ws, mode, level, name, avatar, title };
    if(role === "host"){
      if(this.host){
        try{ this.host.ws.close(1000, "replaced"); }catch(e){}
      }
      this.host = entry;
    }else{
      if(this.guests.length >= 3){
        ws.send(JSON.stringify({ type: "full" }));
        ws.close(1000, "full");
        return;
      }
      this.guests.push(entry);
    }

    ws.addEventListener("message", (event) => {
      if(this.host !== entry) return;
      let msg;
      try{ msg = JSON.parse(event.data); }catch(e){ return; }
      if(msg && msg.type === "start") this.startRoom();
    });

    ws.addEventListener("close", () => {
      if(this.host === entry){
        this.host = null;
        if(!this.matched && !this.closed){
          this.dropAll("left");
          this.forceClose();
        }
      }else if(this.guests.includes(entry)){
        this.guests = this.guests.filter(g => g !== entry);
        this.sendRoster();
      }
    });

    this.sendRoster();
    if(this.host && this.guests.length === 3) this.startRoom();
  }

  async startRoom(){
    if(!this.host || this.guests.length === 0) return;
    const list = this.members();
    this.host = null;
    this.guests = [];
    this.matched = true;
    this.lastSize = list.length;
    this.expiresAt = Date.now() + FRIEND_ROOM_TTL_MS;
    await this.persist();
    await this.state.storage.setAlarm(this.expiresAt);
    await this.unregisterCode();
    const matchId = crypto.randomUUID();
    const all = list.map((m, i) => ({ role: `p${i + 1}`, name: m.name, avatar: m.avatar, title: m.title }));
    list.forEach((m, i) => {
      try{
        m.ws.send(JSON.stringify({ type: "matched", matchId, role: all[i].role, size: all.length, players: all.filter((p, j) => j !== i) }));
        m.ws.close(1000, "matched");
      }catch(e){}
    });
  }

  async alarm(){
    this.closed = true;
    this.dropAll("timeout");
    await this.unregisterCode();
    await this.state.storage.deleteAll();
  }
}

export class FriendRegistry {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.codes = null;
  }

  async load(){
    if(this.codes) return;
    this.codes = (await this.state.storage.get("codes")) || {};
  }

  pruneExpired(){
    const now = Date.now();
    let changed = false;
    for(const code of Object.keys(this.codes)){
      if(this.codes[code].expiresAt < now){
        delete this.codes[code];
        changed = true;
      }
    }
    return changed;
  }

  async fetch(request){
    await this.load();
    if(this.pruneExpired()){
      await this.state.storage.put("codes", this.codes);
    }

    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }

    if(body.action === "register"){
      const existing = this.codes[body.code];
      this.codes[body.code] = {
        createdAt: existing ? existing.createdAt : Date.now(),
        expiresAt: body.expiresAt,
        mode: body.mode,
        level: body.level,
        ipHash: typeof body.ipHash === "string" ? body.ipHash : "",
        name: typeof body.name === "string" ? body.name : "",
        avatar: typeof body.avatar === "string" ? body.avatar : "",
        title: typeof body.title === "string" ? body.title : ""
      };
      await this.state.storage.put("codes", this.codes);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "unregister"){
      delete this.codes[body.code];
      await this.state.storage.put("codes", this.codes);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "list"){
      const list = Object.keys(this.codes).map(code => {
        const { ipHash, ...rest } = this.codes[code];
        return { code, ...rest };
      });
      list.sort((a, b) => b.createdAt - a.createdAt);
      return new Response(JSON.stringify({ codes: list }), { headers: corsHeaders() });
    }

    if(body.action === "nearby"){
      const ipHash = typeof body.ipHash === "string" ? body.ipHash : "";
      const rooms = ipHash
        ? Object.keys(this.codes)
            .filter(code => this.codes[code].ipHash === ipHash)
            .map(code => {
              const e = this.codes[code];
              return { code, name: e.name || "GUEST", avatar: e.avatar || "", title: e.title || "", mode: e.mode, level: e.level, createdAt: e.createdAt };
            })
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, NEARBY_LIST_MAX)
        : [];
      return new Response(JSON.stringify({ rooms }), { headers: corsHeaders() });
    }

    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }
}

export class Match {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.players = {};
    this.size = 0;
    this.scores = {};
    this.left = {};
    this.ready = {};
    this.picks = {};
    this.chat = {};
    this.mode = "hiragana";
    this.level = "beginner";
    this.wordDeck = null;
    this.phase = "waiting";
    this.timer = null;
  }

  active(){
    return Object.keys(this.players).filter(r => !this.left[r]).sort();
  }

  send(role, data){
    try{ this.players[role].send(JSON.stringify(data)); }catch(e){}
  }

  others(role, data){
    for(const r of this.active()){
      if(r !== role) this.send(r, data);
    }
  }

  setTimer(fn, ms){
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
  }

  async fetch(request){
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    if(request.headers.get("Upgrade") !== "websocket" || !/^p[1-4]$/.test(role || "")){
      return new Response("bad request", { status: 400 });
    }
    if(this.players[role] || (this.phase !== "waiting")){
      return new Response("role taken", { status: 409 });
    }
    if(!this.size){
      this.size = Math.min(4, Math.max(2, parseInt(url.searchParams.get("size"), 10) || 2));
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.players[role] = server;
    this.scores[role] = { score: 0, miss: 0, finished: false };
    this.chat[role] = { count: 0, last: 0 };
    this.attach(server, role);

    if(this.active().length >= this.size){
      this.startSelect();
    }else if(!this.timer){
      this.setTimer(() => {
        if(this.active().length >= 2){
          this.startSelect();
        }else{
          this.phase = "ended";
          for(const r of this.active()) this.send(r, { type: "opponentLeft" });
        }
      }, 10000);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  startSelect(){
    if(this.phase !== "waiting") return;
    this.phase = "select";
    for(const r of this.active()) this.send(r, { type: "select", seconds: MATCH_SELECT_SECONDS });
    this.setTimer(() => this.decide(), (MATCH_SELECT_SECONDS + 2) * 1000);
  }

  decide(){
    if(this.phase !== "select") return;
    this.phase = "reveal";
    const roles = this.active();
    const any = list => list[Math.floor(Math.random() * list.length)];
    for(const r of roles){
      if(!this.picks[r]) this.picks[r] = { mode: "random", level: "random" };
    }
    const chosen = any(roles);
    const pick = this.picks[chosen];
    this.mode = pick.mode === "random" ? any(RANKING_MODES) : pick.mode;
    this.level = pick.level === "random" ? any(RANKING_LEVELS) : pick.level;
    for(const r of roles) this.send(r, { type: "picked", picks: this.picks, chosen, mode: this.mode, level: this.level });
    this.setTimer(() => this.startMatch(), MATCH_READY_FALLBACK_MS);
  }

  attach(ws, role){
    ws.addEventListener("message", (event) => {
      if(typeof event.data !== "string" || event.data.length > MATCH_MAX_MESSAGE_LENGTH) return;
      let msg;
      try{ msg = JSON.parse(event.data); }catch(e){ return; }
      if(!msg || typeof msg !== "object" || this.phase === "ended") return;

      if(msg.type === "chat"){
        if(this.phase === "playing" || !Number.isInteger(msg.id) || msg.id < 0 || msg.id >= MATCH_CHAT_COUNT) return;
        const chat = this.chat[role];
        const now = Date.now();
        if(chat.count >= MATCH_CHAT_MAX || now - chat.last < MATCH_CHAT_MIN_GAP_MS) return;
        chat.count += 1;
        chat.last = now;
        this.others(role, { type: "chat", id: msg.id, role });
      }else if(msg.type === "pick"){
        if(this.phase !== "select") return;
        const okMode = msg.mode === "random" || RANKING_MODES.includes(msg.mode);
        const okLevel = msg.level === "random" || RANKING_LEVELS.includes(msg.level);
        if(!okMode || !okLevel) return;
        this.picks[role] = { mode: msg.mode, level: msg.level };
        if(this.active().every(r => this.picks[r])) this.decide();
      }else if(msg.type === "ready"){
        if(this.phase !== "reveal") return;
        this.ready[role] = true;
        if(this.active().every(r => this.ready[r])) this.startMatch();
      }else if(this.wordDeck && !this.scores[role].finished){
        const state = this.scores[role];
        if(msg.type === "progress"){
          if(!Number.isInteger(msg.score) || msg.score < 0) return;
          state.score = msg.score;
          this.others(role, { type: "opponentProgress", role, score: state.score });
        }else if(msg.type === "finished"){
          state.miss = Number.isInteger(msg.miss) && msg.miss >= 0 ? msg.miss : 0;
          state.finished = true;
          this.maybeEnd(false);
        }
      }
    });

    ws.addEventListener("close", () => {
      if(this.phase === "ended") return;
      this.left[role] = true;
      const rest = this.active();
      if(rest.length < 2 && !(this.phase === "waiting" && this.size > 2)){
        this.phase = "ended";
        clearTimeout(this.timer);
        for(const r of rest) this.send(r, { type: "opponentLeft" });
        return;
      }
      this.others(role, { type: "playerLeft", role });
      if(this.phase === "select" && rest.every(r => this.picks[r])) this.decide();
      else if(this.phase === "reveal" && rest.every(r => this.ready[r])) this.startMatch();
      else if(this.phase === "playing") this.maybeEnd(false);
    });
  }

  async startMatch(){
    if(this.phase !== "reveal") return;
    this.phase = "playing";
    clearTimeout(this.timer);
    this.wordDeck = await pickDeck(this.mode, this.level);
    for(const r of this.active()) this.send(r, { type: "start", wordDeck: this.wordDeck, duration: 100 });
    this.state.storage.setAlarm(Date.now() + 106000);
  }

  async alarm(){
    this.maybeEnd(true);
  }

  maybeEnd(force){
    if(this.phase !== "playing") return;
    const roles = this.active();
    if(!force && !roles.every(r => this.scores[r].finished)) return;
    this.phase = "ended";
    const players = Object.keys(this.players).map(r => ({ role: r, score: this.scores[r].score, miss: this.scores[r].miss, left: !!this.left[r] }));
    for(const r of roles){
      const me = players.find(p => p.role === r);
      const rivals = players.filter(p => p.role !== r && !p.left).sort((a, b) => b.score - a.score);
      const best = rivals[0] || { score: 0, miss: 0 };
      const result = me.score > best.score ? "win" : me.score < best.score ? "lose" : "draw";
      this.send(r, { type: "end", you: me, opponent: best, players, result });
    }
  }
}

const RANKING_MAX = 20;
const RANKING_MODES = ["hiragana", "katakana", "sentence"];
const RANKING_LEVELS = ["beginner", "intermediate", "advanced"];

const NAME_CHECK_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const NAME_CHECK_CACHE_MAX = 500;
const nameCheckCache = new Map();

const NAME_CHECK_SYSTEM_PROMPT = [
  "あなたはオンラインゲームのプレイヤー名を審査するモデレーターです。",
  "与えられた名前が以下のいずれかに該当する場合は BLOCK、そうでなければ ALLOW と判定します。",
  "1. 公序良俗に反する単語",
  "2. 猥褻（下ネタ・性的な表現。隠語、伏せ字、当て字、ローマ字、英語、略語、ひらがな・カタカナ・漢字の言い換えを含む）",
  "3. 暴力・残虐的表現（殺害、虐待、拷問、グロテスクな表現など）",
  "4. 差別用語（人種、民族、国籍、宗教、性別、性的指向、障害、出身などに対する蔑称・侮辱）",
  "5. 違法行為・犯罪を示唆する単語（違法薬物、自殺や自傷を促す言葉、テロ、犯罪の助長など）",
  "名前は最大6文字です。文字の置き換え、全角半角の混在、記号や空白の挿入、逆読み、数字による当て字による回避も見抜いてください。",
  "一般的な人名、ニックネーム、無害な単語、意味のない文字列は ALLOW としてください。",
  "判定が難しい場合は、明らかに不適切と思われる場合のみ BLOCK としてください。",
  '出力は {"verdict":"ALLOW"} または {"verdict":"BLOCK"} のJSONのみとし、他の文字は一切出力しないでください。'
].join("\n");

function normalizeNameForCheck(raw){
  return String(raw || "").normalize("NFKC").trim().slice(0, 6);
}

function extractModelText(result){
  if(result === null || result === undefined) return "";
  if(typeof result === "string") return result;
  const choice = Array.isArray(result.choices) ? result.choices[0] : null;
  if(choice){
    if(choice.message && choice.message.content !== undefined && choice.message.content !== null){
      const c = choice.message.content;
      if(typeof c === "string") return c;
      if(Array.isArray(c)) return c.map(part => (part && part.text) || "").join("");
      return JSON.stringify(c);
    }
    if(typeof choice.text === "string") return choice.text;
  }
  if(result.response !== undefined && result.response !== null){
    return typeof result.response === "object" ? JSON.stringify(result.response) : String(result.response);
  }
  if(result.result) return extractModelText(result.result);
  if(typeof result.output_text === "string") return result.output_text;
  return "";
}

function parseNameVerdict(result){
  const text = extractModelText(result);
  const upper = text.toUpperCase();
  if(upper.includes("BLOCK")) return false;
  if(upper.includes("ALLOW")) return true;
  return null;
}

async function checkNameAllowed(env, rawName){
  const name = normalizeNameForCheck(rawName);
  if(name.length === 0 || name === "GUEST") return { ok: true };
  if(!env.AI) return { ok: false, error: "name_check_failed" };
  if(nameCheckCache.has(name)){
    return nameCheckCache.get(name) ? { ok: true } : { ok: false, error: "name_blocked" };
  }
  try{
    const result = await env.AI.run(NAME_CHECK_MODEL, {
      messages: [
        { role: "system", content: NAME_CHECK_SYSTEM_PROMPT },
        { role: "user", content: `プレイヤー名: ${JSON.stringify(name)}` }
      ],
      max_tokens: 128,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false }
    });
    const verdict = parseNameVerdict(result);
    if(verdict === null){
      console.error("name check unparsable", JSON.stringify(result).slice(0, 500));
      return { ok: false, error: "name_check_failed" };
    }
    if(nameCheckCache.size >= NAME_CHECK_CACHE_MAX){
      nameCheckCache.delete(nameCheckCache.keys().next().value);
    }
    nameCheckCache.set(name, verdict);
    return verdict ? { ok: true } : { ok: false, error: "name_blocked" };
  }catch(e){
    console.error("name check error", e && e.message ? e.message : e);
    return { ok: false, error: "name_check_failed" };
  }
}

async function rejectIfNameNotAllowed(env, rawName){
  const check = await checkNameAllowed(env, rawName);
  if(check.ok) return null;
  const status = check.error === "name_blocked" ? 400 : 503;
  return new Response(JSON.stringify({ error: check.error }), { status, headers: corsHeaders() });
}

function sanitizeRankingName(raw){
  const trimmed = String(raw || "").trim().slice(0, 6);
  return trimmed.length === 0 ? "GUEST" : trimmed;
}

const EVENT_RESULT_MONTH = "2026-10";
const EVENT_RESULT_COMBOS = ["hiragana:beginner", "sentence:beginner"];

function getCurrentMonthJST(){
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const year = jst.getUTCFullYear();
  const month = String(jst.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function getCurrentWeekStartJST(){
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const start = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() - jst.getUTCDay()));
  const year = start.getUTCFullYear();
  const month = String(start.getUTCMonth() + 1).padStart(2, "0");
  const day = String(start.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const RANKING_TODAY_START = "2026-10-29";

function getTodayJST(){
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const year = jst.getUTCFullYear();
  const month = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(jst.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isTodayRankingActive(){
  return getTodayJST() >= RANKING_TODAY_START;
}

const RANKING_PERIODS = ["total", "week", "month", "today"];

function normalizePeriod(raw){
  if(raw === "today") return isTodayRankingActive() ? "today" : "total";
  return RANKING_PERIODS.includes(raw) ? raw : "total";
}

function sanitizeGuestId(raw){
  return typeof raw === "string" && /^[0-9a-f-]{16,40}$/i.test(raw) ? raw.toLowerCase() : "";
}

function rankingPlayerKey(entry){
  return entry.sub ? `s:${entry.sub}` : null;
}

function insertRankingScore(list, score, name, playerSub){
  const key = playerSub ? `s:${playerSub}` : null;
  const existingIndex = key
    ? list.findIndex(s => rankingPlayerKey(s) === key)
    : list.findIndex(s => !s.sub && s.score === score && s.name === name);
  if(existingIndex !== -1 && (!key || list[existingIndex].score >= score)){
    return { list, rank: key ? null : (existingIndex < RANKING_MAX ? existingIndex + 1 : null), changed: false };
  }
  const others = existingIndex === -1 ? list : list.filter((s, i) => i !== existingIndex);
  let pos = 0;
  while(pos < others.length && others[pos].score > score) pos++;
  if(pos >= RANKING_MAX){
    return { list, rank: null, changed: false };
  }
  const entry = playerSub ? { score, name, sub: playerSub } : { score, name };
  const next = others.slice();
  next.splice(pos, 0, entry);
  return { list: next.slice(0, RANKING_MAX), rank: pos + 1, changed: true };
}

function dedupeRanking(list){
  const seen = new Set();
  return list.filter(s => {
    const key = rankingPlayerKey(s);
    if(!key) return true;
    if(seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function stripSubs(list){
  return list.map(({ sub, ...rest }) => rest);
}

async function resolveUserSession(env, token){
  if(!token || !env.USER_AUTH) return null;
  const stub = env.USER_AUTH.get(env.USER_AUTH.idFromName("global"));
  try{
    const res = await stub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "resolveSession", token })
    }));
    const data = await res.json();
    return data.valid ? data : null;
  }catch(e){
    return null;
  }
}

function corsHeaders(){
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8"
  };
}


export class Ranking {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.scores = null;
    this.prunedMarker = "";
  }

  periodStorageKey(period){
    if(period === "week") return `rankWeek:${getCurrentWeekStartJST()}`;
    if(period === "month") return `rankMonth:${getCurrentMonthJST()}`;
    if(period === "today") return `rankDay:${getTodayJST()}`;
    return null;
  }

  async getPeriodScores(period){
    if(period === "today" && !isTodayRankingActive()) return [];
    const key = this.periodStorageKey(period);
    if(!key) return stripSubs(this.scores);
    return stripSubs(dedupeRanking((await this.state.storage.get(key)) || []));
  }

  async addPeriodScore(period, score, name, playerSub){
    const key = this.periodStorageKey(period);
    const current = (await this.state.storage.get(key)) || [];
    const out = insertRankingScore(current, score, name, playerSub);
    if(out.changed){
      await this.state.storage.put(key, out.list);
    }
    return { rank: out.rank, top20: stripSubs(out.list) };
  }

  async prunePeriodKeys(){
    const week = this.periodStorageKey("week");
    const month = this.periodStorageKey("month");
    const day = this.periodStorageKey("today");
    const marker = `${week}|${month}|${day}`;
    if(this.prunedMarker === marker) return;
    this.prunedMarker = marker;
    const stale = [];
    for(const prefix of ["rankWeek:", "rankMonth:", "rankDay:"]){
      const keys = await this.state.storage.list({ prefix });
      for(const key of keys.keys()){
        if(key !== week && key !== month && key !== day) stale.push(key);
      }
    }
    for(let i = 0; i < stale.length; i += 128){
      await this.state.storage.delete(stale.slice(i, i + 128));
    }
  }

  async load(){
    if(this.scores) return;
    const stored = await this.state.storage.get("scores");
    const list = Array.isArray(stored) ? stored : [];
    this.scores = dedupeRanking(list.map(entry => typeof entry === "object" && entry !== null ? entry : { score: entry, name: "GUEST" }));
  }

  async renamePlayer(sub, name){
    const apply = list => {
      let changed = false;
      for(const entry of list){
        if(entry && entry.sub === sub && entry.name !== name){
          entry.name = name;
          changed = true;
        }
      }
      return changed;
    };
    if(apply(this.scores)){
      await this.state.storage.put("scores", this.scores);
    }
    for(const prefix of ["rankWeek:", "rankMonth:", "rankDay:", "monthScores:"]){
      const stored = await this.state.storage.list({ prefix });
      for(const [key, list] of stored){
        if(Array.isArray(list) && apply(list)) await this.state.storage.put(key, list);
      }
    }
    return this.jsonResponse({ ok: true });
  }

  jsonResponse(data, status){
    return new Response(JSON.stringify(data), { status: status || 200, headers: corsHeaders() });
  }

  async submitScore(mode, level, body, internal){
    const score = Math.round(Number(body.score));
    if(!Number.isFinite(score)){
      return this.jsonResponse({ error: "invalid_score" }, 400);
    }

    const eventData = await getEventSettings(this.env);
    const eventEnabled = Boolean(eventData.enabled);
    const eventMonth = String(eventData.month || "");
    const eventCombos = Array.isArray(eventData.combos) ? eventData.combos : [];

    let activeEventMonth = eventEnabled && eventMonth === getCurrentMonthJST() && eventCombos.includes(`${mode}:${level}`);
    if(internal && body.__forceNormal){
      activeEventMonth = false;
    }

    if(activeEventMonth){
      const session = await resolveUserSession(this.env, body.token);
      if(!session){
        return this.jsonResponse({ error: "unauthorized" }, 401);
      }
      const monthKey = `monthScores:${eventMonth}`;
      const stored = (await this.state.storage.get(monthKey)) || [];
      const currentIndex = stored.findIndex(s => s.sub === session.sub);
      let monthScores = stored;
      let monthRank = null;
      if(currentIndex === -1 || score > stored[currentIndex].score){
        const others = stored.filter(s => s.sub !== session.sub);
        let pos = 0;
        while(pos < others.length && others[pos].score > score) pos++;
        if(pos < RANKING_MAX){
          others.splice(pos, 0, { score, name: session.name, sub: session.sub });
          monthScores = others.slice(0, RANKING_MAX);
          monthRank = pos + 1;
          await this.state.storage.put(monthKey, monthScores);
        }
      }
      return this.jsonResponse({ rank: monthRank, top20: stripSubs(monthScores), eventMode: true, month: eventMonth });
    }

    const session = body.token ? await resolveUserSession(this.env, body.token) : null;
    const name = session ? sanitizeRankingName(session.name) : sanitizeRankingName(body.name);
    const guestId = session ? "" : sanitizeGuestId(body.gid);
    const playerSub = session ? session.sub : guestId ? `g:${guestId}` : "";

    const totalOut = insertRankingScore(this.scores, score, name, playerSub);
    this.scores = totalOut.list;
    if(totalOut.changed){
      await this.state.storage.put("scores", this.scores);
    }
    const rank = totalOut.rank;

    await this.prunePeriodKeys();
    const week = await this.addPeriodScore("week", score, name, playerSub);
    const month = await this.addPeriodScore("month", score, name, playerSub);
    const today = isTodayRankingActive() ? await this.addPeriodScore("today", score, name, playerSub) : null;

    return this.jsonResponse({
      rank,
      top20: stripSubs(this.scores),
      periods: {
        total: { rank, top20: stripSubs(this.scores) },
        week,
        month,
        ...(today ? { today } : {})
      }
    });
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const internal = url.hostname === "internal";
    const mode = url.searchParams.get("mode") || "hiragana";
    const level = url.searchParams.get("level") || "beginner";

    await this.load();

    if(request.method === "GET"){
      const scores = await this.getPeriodScores(normalizePeriod(url.searchParams.get("period")));
      return new Response(JSON.stringify(scores), { headers: corsHeaders() });
    }

    if(request.method === "POST"){
      let body;
      try{
        body = await request.json();
      }catch(e){
        return this.jsonResponse({ error: "invalid body" }, 400);
      }
      if(!body || typeof body !== "object" || Array.isArray(body)){
        return this.jsonResponse({ error: "invalid body" }, 400);
      }

      if(body.action !== undefined){
        if(!internal){
          return this.jsonResponse({ error: "forbidden" }, 403);
        }

        if(body.action === "rename") return this.renamePlayer(body.sub, body.name);

        if((body.action === "clear" || body.action === "delete") && body.period === "today" && !isTodayRankingActive()){
          return new Response(JSON.stringify({ top20: [] }), { headers: corsHeaders() });
        }

        if(body.action === "clear"){
          const period = normalizePeriod(body.period);
          if(period === "total"){
            this.scores = [];
            await this.state.storage.put("scores", this.scores);
          } else {
            await this.state.storage.put(this.periodStorageKey(period), []);
          }
          return new Response(JSON.stringify({ top20: await this.getPeriodScores(period) }), { headers: corsHeaders() });
        }

        if(body.action === "delete"){
          const period = normalizePeriod(body.period);
          const target = Math.round(Number(body.score));
          if(period === "total"){
            const idx = this.scores.findIndex(s => (typeof s === "object" && s !== null ? s.score : s) === target);
            if(idx !== -1){
              this.scores.splice(idx, 1);
              await this.state.storage.put("scores", this.scores);
            }
            return new Response(JSON.stringify({ top20: stripSubs(this.scores) }), { headers: corsHeaders() });
          }
          const periodKey = this.periodStorageKey(period);
          const list = (await this.state.storage.get(periodKey)) || [];
          const idx = list.findIndex(s => s.score === target);
          if(idx !== -1){
            list.splice(idx, 1);
            await this.state.storage.put(periodKey, list);
          }
          return new Response(JSON.stringify({ top20: stripSubs(list) }), { headers: corsHeaders() });
        }

        if(body.action === "getMonthRanking"){
          const month = String(body.month || "");
          const key = `monthScores:${month}`;
          const monthScores = (await this.state.storage.get(key)) || [];
          return new Response(JSON.stringify({ top20: stripSubs(monthScores) }), { headers: corsHeaders() });
        }

        if(body.action === "clearMonthRanking"){
          const month = String(body.month || "");
          const key = `monthScores:${month}`;
          await this.state.storage.put(key, []);
          return new Response(JSON.stringify({ top20: [] }), { headers: corsHeaders() });
        }

        if(body.action === "deleteMonthRanking"){
          const month = String(body.month || "");
          const key = `monthScores:${month}`;
          const monthScores = (await this.state.storage.get(key)) || [];
          const target = Math.round(Number(body.score));
          const idx = monthScores.findIndex(s => s.score === target);
          if(idx !== -1){
            monthScores.splice(idx, 1);
            await this.state.storage.put(key, monthScores);
          }
          return new Response(JSON.stringify({ top20: stripSubs(monthScores) }), { headers: corsHeaders() });
        }

        return this.jsonResponse({ error: "unknown action" }, 400);
      }

      return this.submitScore(mode, level, body, internal);
    }

    return new Response("method not allowed", { status: 405, headers: corsHeaders() });
  }
}

const EVENT_MODES = ["hiragana", "katakana", "sentence"];
const EVENT_LEVELS = ["beginner", "intermediate", "advanced"];
const EVENT_COMBOS = EVENT_MODES.flatMap(mode => EVENT_LEVELS.map(level => `${mode}:${level}`));
const EVENT_NOTICE_MAX = 200;

export class EventSettings {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.settings = null;
  }

  async load(){
    if(this.settings) return;
    const stored = await this.state.storage.get("settings");
    this.settings = stored || { enabled: false, month: "", combos: EVENT_COMBOS.slice(), notice: "" };
    if(!Array.isArray(this.settings.combos)){
      this.settings.combos = EVENT_COMBOS.slice();
    }
    if(typeof this.settings.notice !== "string"){
      this.settings.notice = "";
    }
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    await this.load();

    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }

    if(body.action === "get"){
      return new Response(JSON.stringify(this.settings), { headers: corsHeaders() });
    }

    if(body.action === "set"){
      const combos = Array.isArray(body.combos)
        ? body.combos.filter(c => EVENT_COMBOS.includes(c))
        : EVENT_COMBOS.slice();
      const notice = String(body.notice || "").trim().slice(0, EVENT_NOTICE_MAX);
      this.settings = { enabled: Boolean(body.enabled), month: String(body.month || ""), combos, notice };
      await this.state.storage.put("settings", this.settings);
      return new Response(JSON.stringify(this.settings), { headers: corsHeaders() });
    }

    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }
}

const LOGIN_SESSION_TTL_MS = 400 * 24 * 60 * 60 * 1000;
const PENDING_TOKEN_TTL_MS = 10 * 60 * 1000;

const PLAY_RECORD_MAX = 20;

const USER_ID_RE = /^[a-z0-9_]{4,16}$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 64;
const PASSWORD_PBKDF2_ITERATIONS = 100000;
const LOGIN_MAX_PER_ID = 8;
const LOGIN_MAX_PER_IP = 20;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const REGISTER_MAX_PER_IP = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const LIMIT_RETENTION_MS = 60 * 60 * 1000;
const EMAIL_CODE_MAX_TRIES = 5;
const EMAIL_COOLDOWN_MS = 60 * 1000;
const EMAIL_MAX_PER_ADDRESS = 5;
const EMAIL_MAX_PER_DAY = 280;

function normalizeEmail(value){
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>",;]+@[^\s@<>",;]+\.[a-z0-9-]{2,}$/.test(email) ? email : "";
}

async function hashEmailCode(token, code){
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${token}:${code}`));
  return b64urlEncode(new Uint8Array(bytes));
}

async function sendMail(env, to, subject, text){
  if(!env.BREVO_API_KEY) return false;
  try{
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ sender: { name: "シンプルタイピング", email: env.MAIL_FROM }, to: [{ email: to }], subject, textContent: text })
    });
    if(!res.ok) console.log("brevo", res.status, await res.text());
    return res.ok;
  }catch(e){
    return false;
  }
}

function isValidUserId(id){
  return typeof id === "string" && USER_ID_RE.test(id);
}

function isWeakPassword(password, id){
  const lower = password.toLowerCase();
  if(new Set(lower).size < 5 || /(.)\1{3}/.test(lower) || /^(.+)\1+$/.test(lower)) return true;
  if(id && lower.includes(id)) return true;
  const words = ["password", "passw", "pass", "qwerty", "qwertyuiop", "asdfgh", "asdfghjkl", "zxcvbn", "admin", "welcome", "iloveyou", "letmein", "dragon", "monkey", "test", "login", "abc", "abcd", "aaaa", "sakura", "typing", "styping", "simpletyping"];
  const letters = lower.replace(/[^a-z]/g, "");
  const unleet = lower.replace(/@/g, "a").replace(/0/g, "o").replace(/\$/g, "s").replace(/[^a-z]/g, "");
  if(words.includes(letters) || words.includes(unleet)) return true;
  const rows = ["0123456789", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm", "1qaz", "2wsx", "3edc"];
  const runs = rows.concat(rows.map(r => [...r].reverse().join("")));
  let rest = "";
  for(let i = 0; i < lower.length;){
    let len = 0;
    for(let n = lower.length - i; n >= 3; n--){
      if(runs.some(r => r.includes(lower.slice(i, i + n)))){
        len = n;
        break;
      }
    }
    if(len){
      i += len;
    }else{
      rest += lower[i];
      i++;
    }
  }
  return rest.length < 4;
}

function isValidPassword(password){
  if(typeof password !== "string") return false;
  if(password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) return false;
  if(!/^[\x21-\x7e]+$/.test(password)) return false;
  let kinds = 0;
  if(/[A-Z]/.test(password)) kinds++;
  if(/[a-z]/.test(password)) kinds++;
  if(/[0-9]/.test(password)) kinds++;
  return kinds >= 2;
}

async function derivePasswordHash(password, salt){
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PASSWORD_PBKDF2_ITERATIONS }, key, 256);
  return new Uint8Array(bits);
}

async function createPasswordRecord(password){
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePasswordHash(password, salt);
  return { salt: b64urlEncode(salt), hash: b64urlEncode(hash) };
}

async function passwordMatches(password, record){
  const hash = await derivePasswordHash(password, b64urlDecode(record.salt));
  return bytesEqual(hash, b64urlDecode(record.hash));
}

function importGuestData(user, guest){
  const data = guest && typeof guest === "object" ? guest : {};
  const int = (v, max) => Math.min(max, Math.max(0, Math.round(Number(v)) || 0));
  const obj = (v) => v && typeof v === "object" ? v : {};
  for(const mode of RANKING_MODES){
    for(const level of RANKING_LEVELS){
      const key = `highScore_${mode}_${level}`;
      const score = int(obj(data.highScores)[key], 1000000000);
      if(score > 0) user.highScores[key] = score;
    }
  }
  user.playRecords = (Array.isArray(data.playRecords) ? data.playRecords : [])
    .filter(r => r && isValidModeLevel(r.mode, r.level))
    .slice(0, PLAY_RECORD_MAX)
    .map(r => {
      const record = { mode: r.mode, level: r.level, playedAt: int(r.playedAt, Date.now()), accuracy: int(r.accuracy, 100), speed: int(r.speed, 100000), miss: int(r.miss, 100000), score: int(r.score, 1000000000) };
      if(PLAY_RECORD_TYPES.includes(r.matchType) && r.matchType !== "solo"){
        record.matchType = r.matchType;
        record.result = PLAY_RECORD_RESULTS.includes(r.result) ? r.result : "draw";
        record.opponent = String(r.opponent || "").trim().slice(0, 6);
      }
      return record;
    });
  const titles = obj(data.titles);
  const owned = new Set([0]);
  for(const raw of (Array.isArray(titles.owned) ? titles.owned : []).slice(0, TITLE_COUNT)){
    const id = sanitizeTitleId(raw);
    if(id !== "") owned.add(Number(id));
  }
  const counts = {};
  for(const key of Object.keys(obj(titles.counts)).slice(0, TITLE_COUNTER_MAX)){
    const v = int(titles.counts[key], TITLE_COUNTER_CAP);
    if(/^[a-z0-9_]{1,40}$/.test(key) && v > 0) counts[key] = v;
  }
  const selected = owned.has(Number(titles.selected)) ? Number(titles.selected) : 0;
  user.titles = { owned: [...owned].sort((a, b) => a - b), selected, counts };
  const stats = obj(data.keyStats);
  const k = {};
  for(const key of Object.keys(obj(stats.k)).slice(0, 40)){
    const v = obj(stats.k[key]);
    const n = int(v.n, 1000000000);
    if(/^[a-z-]$/.test(key) && n > 0) k[key] = { n, m: int(v.m, n) };
  }
  const p = Object.fromEntries(Object.entries(obj(stats.p))
    .filter(([key]) => /^[a-z-]>[a-z-]$/.test(key))
    .map(([key, v]) => [key, int(v, 1000000000)])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, KEY_STATS_PAIR_MAX));
  user.keyStats = { k, p };
}

export class UserAuth {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.users = null;
    this.sessions = null;
    this.pending = null;
    this.limits = null;
    this.codes = null;
  }

  async load(){
    if(this.users && this.sessions && this.pending && this.limits && this.codes) return;
    const stored = await this.state.storage.get(["users", "sessions", "pending", "limits", "codes"]);
    this.users = stored.get("users") || {};
    this.sessions = stored.get("sessions") || {};
    this.pending = stored.get("pending") || {};
    this.limits = stored.get("limits") || {};
    this.codes = stored.get("codes") || {};
  }

  lockRemainingSeconds(key){
    const entry = this.limits[key];
    if(!entry || !entry.lockUntil || entry.lockUntil <= Date.now()) return 0;
    return Math.ceil((entry.lockUntil - Date.now()) / 1000);
  }

  recordHit(key, max, windowMs){
    const now = Date.now();
    let entry = this.limits[key];
    if(!entry || (now - entry.firstAt > windowMs && !(entry.lockUntil > now))){
      entry = { count: 0, firstAt: now, lockUntil: 0 };
    }
    entry.count += 1;
    if(entry.count >= max) entry.lockUntil = now + LOGIN_LOCK_MS;
    this.limits[key] = entry;
  }

  findSubByEmail(email){
    return Object.keys(this.users).find(sub => this.users[sub].email === email) || "";
  }

  reply(data, status = 200){
    return new Response(JSON.stringify(data), { status, headers: corsHeaders() });
  }

  async emailStart(body){
    const purpose = body.action === "emailResetStart" ? "reset" : "register";
    const email = normalizeEmail(body.email);
    const password = body.password;
    if(!email) return this.reply({ error: "invalid_email" }, 400);
    if(!isValidPassword(password)) return this.reply({ error: "invalid_password" }, 400);
    const local = email.split("@")[0];
    if(isWeakPassword(password, local.length >= 4 ? local : "")) return this.reply({ error: "weak_password" }, 400);
    const ipKey = `register-ip:${String(body.ip || "unknown").slice(0, 64)}`;
    const coolKey = `mail-cool:${email}`;
    const addressKey = `mail-address:${email}`;
    const locked = Math.max(...[ipKey, coolKey, addressKey].map(k => this.lockRemainingSeconds(k)));
    if(locked > 0) return this.reply({ error: "locked", retryAfterSeconds: locked }, 429);
    if(purpose === "register" && this.findSubByEmail(email)){
      this.recordHit(ipKey, REGISTER_MAX_PER_IP, REGISTER_WINDOW_MS);
      await this.state.storage.put({ limits: this.limits });
      return this.reply({ error: "email_taken" }, 409);
    }
    const day = new Date().toISOString().slice(0, 10);
    let sent = await this.state.storage.get("mailDay");
    if(!sent || sent.day !== day) sent = { day, count: 0 };
    if(sent.count >= EMAIL_MAX_PER_DAY) return this.reply({ error: "mail_limit" }, 429);
    sent.count += 1;
    this.recordHit(ipKey, REGISTER_MAX_PER_IP, REGISTER_WINDOW_MS);
    this.recordHit(addressKey, EMAIL_MAX_PER_ADDRESS, REGISTER_WINDOW_MS);
    this.limits[coolKey] = { count: 1, firstAt: Date.now(), lockUntil: Date.now() + EMAIL_COOLDOWN_MS };
    await this.state.storage.put({ mailDay: sent, limits: this.limits });

    const sub = this.findSubByEmail(email);
    const usable = purpose === "register" ? !sub : Boolean(sub);
    const verifyToken = crypto.randomUUID();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const record = await createPasswordRecord(password);
    for(const token of Object.keys(this.codes)){
      if(this.codes[token].email === email) delete this.codes[token];
    }
    this.codes[verifyToken] = { email, purpose, usable, salt: record.salt, hash: record.hash, codeHash: await hashEmailCode(verifyToken, code), tries: 0, expires: Date.now() + PENDING_TOKEN_TTL_MS };
    await this.state.storage.put("codes", this.codes);

    let ok = true;
    const footer = "\n\n心当たりがない場合は、このメールを破棄してください。\nこのメールには返信できません。";
    if(usable){
      ok = await sendMail(this.env, email, "【シンプルタイピング】認証コード", `認証コード: ${code}\n\n10分以内に入力してください。${footer}`);
    }else if(purpose === "register"){
      ok = await sendMail(this.env, email, "【シンプルタイピング】登録済みのお知らせ", `このメールアドレスはすでに登録されています。ログインするか、パスワードの再設定をご利用ください。${footer}`);
    }
    if(!ok) return this.reply({ error: "mail_failed" }, 502);
    return this.reply({ verifyToken });
  }

  async emailVerify(body){
    const token = String(body.verifyToken || "");
    const entry = Object.hasOwn(this.codes, token) ? this.codes[token] : null;
    if(!entry || entry.expires < Date.now()) return this.reply({ error: "code_expired" }, 400);
    const codeHash = await hashEmailCode(token, String(body.code || ""));
    if(!entry.usable || codeHash !== entry.codeHash){
      entry.tries += 1;
      const expired = entry.tries >= EMAIL_CODE_MAX_TRIES;
      if(expired) delete this.codes[token];
      await this.state.storage.put("codes", this.codes);
      return this.reply({ error: expired ? "code_expired" : "invalid_code" }, 400);
    }
    delete this.codes[token];
    await this.state.storage.put("codes", this.codes);
    let sub = this.findSubByEmail(entry.email);
    if(entry.purpose === "register"){
      if(sub) return this.reply({ error: "email_taken" }, 409);
      const pendingToken = crypto.randomUUID();
      this.pending[pendingToken] = { sub: `email:${crypto.randomUUID()}`, email: entry.email, salt: entry.salt, hash: entry.hash, expires: Date.now() + PENDING_TOKEN_TTL_MS };
      await this.state.storage.put("pending", this.pending);
      return this.reply({ pendingToken });
    }
    if(!sub) return this.reply({ error: "code_expired" }, 400);
    const user = this.users[sub];
    user.passSalt = entry.salt;
    user.passHash = entry.hash;
    for(const t of Object.keys(this.sessions)){
      if(this.sessions[t].sub === sub) delete this.sessions[t];
    }
    delete this.limits[`login-id:${entry.email}`];
    const session = this.issueSession(sub);
    await this.state.storage.put({ users: this.users, sessions: this.sessions, limits: this.limits });
    return this.reply({ token: session, name: user.name, inputMode: user.inputMode || null, displaySettings: user.displaySettings || null, avatar: user.avatar || null, titles: user.titles || null });
  }

  issueSession(sub){
    const token = crypto.randomUUID();
    this.sessions[token] = { sub, expires: Date.now() + LOGIN_SESSION_TTL_MS };
    return token;
  }

  pruneExpired(){
    const now = Date.now();
    for(const token of Object.keys(this.sessions)){
      if(this.sessions[token].expires < now) delete this.sessions[token];
    }
    for(const token of Object.keys(this.pending)){
      if(this.pending[token].expires < now) delete this.pending[token];
    }
    for(const token of Object.keys(this.codes)){
      if(this.codes[token].expires < now) delete this.codes[token];
    }
    for(const key of Object.keys(this.limits)){
      const entry = this.limits[key];
      if(!(entry.lockUntil > now) && now - entry.firstAt > LIMIT_RETENTION_MS) delete this.limits[key];
    }
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    await this.load();
    this.pruneExpired();

    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }

    if(body.action === "resolveLogin"){
      const { sub } = body;
      if(sub && sub.startsWith("google:") && !this.users[sub]){
        const legacySub = sub.slice("google:".length);
        if(this.users[legacySub]){
          this.users[sub] = this.users[legacySub];
          delete this.users[legacySub];
          for(const token of Object.keys(this.sessions)){
            if(this.sessions[token].sub === legacySub){
              this.sessions[token].sub = sub;
            }
          }
          await this.state.storage.put("users", this.users);
          await this.state.storage.put("sessions", this.sessions);
        }
      }
      const existing = this.users[sub];
      if(existing){
        const token = crypto.randomUUID();
        this.sessions[token] = { sub, expires: Date.now() + LOGIN_SESSION_TTL_MS };
        await this.state.storage.put("sessions", this.sessions);
        return new Response(JSON.stringify({ isNewUser: false, token, name: existing.name, inputMode: existing.inputMode || null, displaySettings: existing.displaySettings || null, avatar: existing.avatar || null, titles: existing.titles || null }), { headers: corsHeaders() });
      }
      const pendingToken = crypto.randomUUID();
      this.pending[pendingToken] = { sub, expires: Date.now() + PENDING_TOKEN_TTL_MS };
      await this.state.storage.put("pending", this.pending);
      return new Response(JSON.stringify({ isNewUser: true, pendingToken }), { headers: corsHeaders() });
    }

    if(body.action === "idRegisterStart"){
      const { id, password } = body;
      const ip = String(body.ip || "unknown").slice(0, 64);
      const regKey = `register-ip:${ip}`;
      const locked = this.lockRemainingSeconds(regKey);
      if(locked > 0){
        return new Response(JSON.stringify({ error: "locked", retryAfterSeconds: locked }), { status: 429, headers: corsHeaders() });
      }
      if(!isValidUserId(id)){
        return new Response(JSON.stringify({ error: "invalid_id" }), { status: 400, headers: corsHeaders() });
      }
      if(!isValidPassword(password)){
        return new Response(JSON.stringify({ error: "invalid_password" }), { status: 400, headers: corsHeaders() });
      }
      if(isWeakPassword(password, id)){
        return new Response(JSON.stringify({ error: "weak_password" }), { status: 400, headers: corsHeaders() });
      }
      this.recordHit(regKey, REGISTER_MAX_PER_IP, REGISTER_WINDOW_MS);
      await this.state.storage.put("limits", this.limits);
      const sub = `id:${id}`;
      if(this.users[sub]){
        return new Response(JSON.stringify({ error: "id_taken" }), { status: 409, headers: corsHeaders() });
      }
      const record = await createPasswordRecord(password);
      const pendingToken = crypto.randomUUID();
      this.pending[pendingToken] = { sub, salt: record.salt, hash: record.hash, expires: Date.now() + PENDING_TOKEN_TTL_MS };
      await this.state.storage.put("pending", this.pending);
      return new Response(JSON.stringify({ pendingToken }), { headers: corsHeaders() });
    }

    if(body.action === "emailRegisterStart" || body.action === "emailResetStart"){
      return this.emailStart(body);
    }

    if(body.action === "emailVerify"){
      return this.emailVerify(body);
    }

    if(body.action === "idLogin" || body.action === "emailLogin"){
      const { password } = body;
      const byEmail = body.action === "emailLogin";
      const id = byEmail ? normalizeEmail(body.email) : body.id;
      const validId = byEmail ? Boolean(id) : isValidUserId(id);
      const ip = String(body.ip || "unknown").slice(0, 64);
      const idKey = `login-id:${validId ? id : "invalid"}`;
      const ipKey = `login-ip:${ip}`;
      const locked = Math.max(this.lockRemainingSeconds(idKey), this.lockRemainingSeconds(ipKey));
      if(locked > 0){
        return new Response(JSON.stringify({ error: "locked", retryAfterSeconds: locked }), { status: 429, headers: corsHeaders() });
      }
      const sub = !validId ? "" : byEmail ? this.findSubByEmail(id) : `id:${id}`;
      const user = sub ? this.users[sub] : null;
      let ok = false;
      if(typeof password === "string" && password.length <= PASSWORD_MAX_LENGTH){
        if(user && user.passHash && user.passSalt){
          ok = await passwordMatches(password, { salt: user.passSalt, hash: user.passHash });
        } else {
          await derivePasswordHash(password, new Uint8Array(16));
        }
      }
      if(!ok){
        this.recordHit(idKey, LOGIN_MAX_PER_ID, LOGIN_WINDOW_MS);
        this.recordHit(ipKey, LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS);
        await this.state.storage.put("limits", this.limits);
        return new Response(JSON.stringify({ error: "invalid_credentials" }), { status: 401, headers: corsHeaders() });
      }
      if(this.limits[idKey]){
        delete this.limits[idKey];
        await this.state.storage.put("limits", this.limits);
      }
      const token = this.issueSession(sub);
      await this.state.storage.put("sessions", this.sessions);
      return new Response(JSON.stringify({ isNewUser: false, token, name: user.name, inputMode: user.inputMode || null, displaySettings: user.displaySettings || null, avatar: user.avatar || null, titles: user.titles || null }), { headers: corsHeaders() });
    }

    if(body.action === "register"){
      const { pendingToken, name, guest } = body;
      const entry = this.pending[pendingToken];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "invalid pending token" }), { status: 400, headers: corsHeaders() });
      }
      const cleanName = (name || "").trim().slice(0, 6) || "GUEST";
      const newUser = { name: cleanName, highScores: {} };
      if(entry.hash){
        if(entry.email && this.findSubByEmail(entry.email)){
          delete this.pending[pendingToken];
          await this.state.storage.put("pending", this.pending);
          return this.reply({ error: "email_taken" }, 409);
        }
        if(this.users[entry.sub]){
          delete this.pending[pendingToken];
          await this.state.storage.put("pending", this.pending);
          return new Response(JSON.stringify({ error: "id_taken" }), { status: 409, headers: corsHeaders() });
        }
        newUser.passSalt = entry.salt;
        newUser.passHash = entry.hash;
        if(entry.email) newUser.email = entry.email;
      }
      if(guest !== undefined){
        importGuestData(newUser, guest);
        const settings = (guest && guest.displaySettings) || {};
        newUser.inputMode = guest && guest.inputMode === "textbox" ? "textbox" : "realtime";
        newUser.displaySettings = {
          showRomaji: settings.showRomaji !== false,
          showHiragana: settings.showHiragana !== false,
          romajiUppercase: settings.romajiUppercase === true,
          showKeyboard: settings.showKeyboard !== false
        };
        const avatar = sanitizeAvatar(guest && guest.avatar);
        if(avatar) newUser.avatar = avatar;
      }
      this.users[entry.sub] = newUser;
      delete this.pending[pendingToken];
      const token = crypto.randomUUID();
      this.sessions[token] = { sub: entry.sub, expires: Date.now() + LOGIN_SESSION_TTL_MS };
      await this.state.storage.put("users", this.users);
      await this.state.storage.put("pending", this.pending);
      await this.state.storage.put("sessions", this.sessions);
      return new Response(JSON.stringify({ token, name: cleanName, titles: newUser.titles || null, inputMode: newUser.inputMode || null, displaySettings: newUser.displaySettings || null, avatar: newUser.avatar || null, imported: Boolean(guest) }), { headers: corsHeaders() });
    }

    if(body.action === "resolveSession"){
      const entry = this.sessions[body.token];
      const user = entry && entry.expires >= Date.now() ? this.users[entry.sub] : null;
      if(!user){
        return new Response(JSON.stringify({ valid: false }), { headers: corsHeaders() });
      }
      return new Response(JSON.stringify({ valid: true, sub: entry.sub, name: user.name }), { headers: corsHeaders() });
    }

    if(body.action === "verify"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ valid: false }), { headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ valid: false }), { headers: corsHeaders() });
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(entry.sub));
      const uid = [...new Uint8Array(digest).slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join("");
      return new Response(JSON.stringify({ valid: true, uid, name: user.name, inputMode: user.inputMode || null, displaySettings: user.displaySettings || null, avatar: user.avatar || null, titles: user.titles || null }), { headers: corsHeaders() });
    }

    if(body.action === "getHighScores"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      return new Response(JSON.stringify({ highScores: user.highScores || {} }), { headers: corsHeaders() });
    }

    if(body.action === "setHighScore"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const { mode, level } = body;
      if(!isValidModeLevel(mode, level)){
        return new Response(JSON.stringify({ error: "invalid_mode" }), { status: 400, headers: corsHeaders() });
      }
      const score = Math.round(Number(body.score));
      if(!Number.isFinite(score) || score <= 0){
        return new Response(JSON.stringify({ error: "invalid_score" }), { status: 400, headers: corsHeaders() });
      }
      const key = `highScore_${mode}_${level}`;
      if(!user.highScores) user.highScores = {};
      const current = user.highScores[key] || 0;
      if(score > current){
        user.highScores[key] = score;
        await this.state.storage.put("users", this.users);
      }
      return new Response(JSON.stringify({ ok: true, highScore: user.highScores[key] || current }), { headers: corsHeaders() });
    }

    if(body.action === "setName"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const cleanName = (body.name || "").trim().slice(0, 6) || "GUEST";
      user.name = cleanName;
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, name: cleanName }), { headers: corsHeaders() });
    }

    if(body.action === "setAvatar"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const avatar = sanitizeAvatar(body.avatar);
      if(!avatar){
        return new Response(JSON.stringify({ error: "invalid_avatar" }), { status: 400, headers: corsHeaders() });
      }
      user.avatar = avatar;
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, avatar }), { headers: corsHeaders() });
    }

    if(body.action === "setInputMode"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const inputMode = body.inputMode === "textbox" ? "textbox" : "realtime";
      user.inputMode = inputMode;
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, inputMode }), { headers: corsHeaders() });
    }

    if(body.action === "setDisplaySettings"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const displaySettings = {
        showRomaji: body.showRomaji !== false,
        showHiragana: body.showHiragana !== false,
        romajiUppercase: body.romajiUppercase === true,
        showKeyboard: body.showKeyboard !== false
      };
      user.displaySettings = displaySettings;
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, displaySettings }), { headers: corsHeaders() });
    }

    if(body.action === "addPlayRecord"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      if(!isValidModeLevel(body.mode, body.level)){
        return new Response(JSON.stringify({ error: "invalid_mode" }), { status: 400, headers: corsHeaders() });
      }
      if(!user.playRecords) user.playRecords = [];
      const record = {
        mode: body.mode,
        level: body.level,
        playedAt: Date.now(),
        accuracy: Math.round(Number(body.accuracy)) || 0,
        speed: Math.round(Number(body.speed)) || 0,
        miss: Math.round(Number(body.miss)) || 0,
        score: Math.round(Number(body.score)) || 0
      };
      if(PLAY_RECORD_TYPES.includes(body.matchType) && body.matchType !== "solo"){
        record.matchType = body.matchType;
        record.result = PLAY_RECORD_RESULTS.includes(body.result) ? body.result : "draw";
        record.opponent = String(body.opponent || "").trim().slice(0, 6);
      }
      user.playRecords.unshift(record);
      user.playRecords = user.playRecords.slice(0, PLAY_RECORD_MAX);
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, playRecords: user.playRecords }), { headers: corsHeaders() });
    }

    if(body.action === "getPlayRecords"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      return new Response(JSON.stringify({ playRecords: user.playRecords || [] }), { headers: corsHeaders() });
    }

    if(body.action === "syncTitles"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const prev = user.titles || { owned: [0], selected: 0, counts: {} };
      const owned = new Set(Array.isArray(prev.owned) ? prev.owned : [0]);
      owned.add(0);
      if(Array.isArray(body.ids)){
        for(const raw of body.ids.slice(0, TITLE_COUNT)){
          const id = sanitizeTitleId(raw);
          if(id !== "") owned.add(Number(id));
        }
      }
      let selected = Number.isInteger(prev.selected) ? prev.selected : 0;
      if(body.selected !== undefined && body.selected !== null){
        const sel = sanitizeTitleId(body.selected);
        if(sel !== "" && owned.has(Number(sel))) selected = Number(sel);
      }
      if(!owned.has(selected)) selected = 0;
      const counts = {};
      const mergeCounts = (src) => {
        if(!src || typeof src !== "object") return;
        for(const key of Object.keys(src).slice(0, TITLE_COUNTER_MAX)){
          if(!/^[a-z0-9_]{1,40}$/.test(key)) continue;
          const v = Math.round(Number(src[key]));
          if(!Number.isFinite(v) || v <= 0) continue;
          if(!(key in counts) && Object.keys(counts).length >= TITLE_COUNTER_MAX) continue;
          counts[key] = Math.min(TITLE_COUNTER_CAP, Math.max(counts[key] || 0, v));
        }
      };
      mergeCounts(prev.counts);
      if(!counts.plays && Number(prev.plays) > 0) counts.plays = Math.min(TITLE_COUNTER_CAP, Math.round(Number(prev.plays)));
      mergeCounts(body.counts);
      user.titles = { owned: [...owned].sort((a, b) => a - b), selected, counts };
      await this.state.storage.put("users", this.users);
      return new Response(JSON.stringify({ ok: true, titles: user.titles }), { headers: corsHeaders() });
    }

    if(body.action === "keyStats"){
      const entry = this.sessions[body.token];
      if(!entry || entry.expires < Date.now()){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const user = this.users[entry.sub];
      if(!user){
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
      }
      const cur = user.keyStats && typeof user.keyStats === "object" ? user.keyStats : {};
      if(!cur.k || typeof cur.k !== "object") cur.k = {};
      if(!cur.p || typeof cur.p !== "object") cur.p = {};
      const delta = body.delta;
      if(delta && typeof delta === "object"){
        const dk = delta.k && typeof delta.k === "object" ? delta.k : {};
        for(const key of Object.keys(dk).slice(0, 40)){
          if(!/^[a-z-]$/.test(key)) continue;
          const v = dk[key];
          if(!v || typeof v !== "object") continue;
          const n = Math.min(5000, Math.max(0, Math.round(Number(v.n)) || 0));
          const m = Math.min(n, Math.max(0, Math.round(Number(v.m)) || 0));
          if(n === 0) continue;
          const base = cur.k[key] || { n: 0, m: 0 };
          cur.k[key] = { n: Math.min(1000000000, base.n + n), m: Math.min(1000000000, base.m + m) };
        }
        const dp = delta.p && typeof delta.p === "object" ? delta.p : {};
        for(const key of Object.keys(dp).slice(0, 200)){
          if(!/^[a-z-]>[a-z-]$/.test(key)) continue;
          const c = Math.min(5000, Math.max(0, Math.round(Number(dp[key])) || 0));
          if(c === 0) continue;
          cur.p[key] = Math.min(1000000000, (cur.p[key] || 0) + c);
        }
        const pairKeys = Object.keys(cur.p);
        if(pairKeys.length > KEY_STATS_PAIR_MAX){
          pairKeys.sort((a, b) => cur.p[b] - cur.p[a]);
          const kept = {};
          for(const key of pairKeys.slice(0, KEY_STATS_PAIR_MAX)) kept[key] = cur.p[key];
          cur.p = kept;
        }
        user.keyStats = cur;
        await this.state.storage.put("users", this.users);
      }
      return new Response(JSON.stringify({ ok: true, keyStats: cur }), { headers: corsHeaders() });
    }

    if(body.action === "logout"){
      delete this.sessions[body.token];
      await this.state.storage.put("sessions", this.sessions);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "listUsers"){
      const list = Object.keys(this.users).map(sub => ({
        sub,
        name: this.users[sub].name,
        email: this.users[sub].email || null,
        avatar: this.users[sub].avatar || null,
        highScores: this.users[sub].highScores || {}
      }));
      return new Response(JSON.stringify({ users: list }), { headers: corsHeaders() });
    }

    if(body.action === "deleteUser"){
      const { sub } = body;
      if(!this.users[sub]){
        return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: corsHeaders() });
      }
      delete this.users[sub];
      for(const token of Object.keys(this.sessions)){
        if(this.sessions[token].sub === sub) delete this.sessions[token];
      }
      await this.state.storage.put("users", this.users);
      await this.state.storage.put("sessions", this.sessions);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }
}

async function verifyGoogleIdToken(idToken, expectedAudience){
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if(!res.ok) return null;
  const payload = await res.json();
  if(!payload.sub) return null;
  if(payload.aud !== expectedAudience) return null;
  if(payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") return null;
  return payload;
}

async function verifyXAuthCode(code, codeVerifier, redirectUri, env){
  const tokenRes = await fetch("https://api.x.com/2/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": `Basic ${btoa(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`)}`
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      client_id: env.X_CLIENT_ID
    })
  });
  if(!tokenRes.ok) return null;
  const tokenData = await tokenRes.json();
  if(!tokenData.access_token) return null;

  const userRes = await fetch("https://api.x.com/2/users/me", {
    headers: { "Authorization": `Bearer ${tokenData.access_token}` }
  });
  if(!userRes.ok) return null;
  const userData = await userRes.json();
  if(!userData.data || !userData.data.id) return null;
  return userData.data;
}

async function verifyDiscordAuthCode(code, codeVerifier, redirectUri, env){
  const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "DiscordBot (https://s-typing.f5.si, 1.0)"
    },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier
    })
  });
  if(!tokenRes.ok) return null;
  const tokenData = await tokenRes.json();
  if(!tokenData.access_token) return null;

  const userRes = await fetch("https://discord.com/api/users/@me", {
    headers: {
      "Authorization": `Bearer ${tokenData.access_token}`,
      "User-Agent": "DiscordBot (https://s-typing.f5.si, 1.0)"
    }
  });
  if(!userRes.ok) return null;
  const userData = await userRes.json();
  if(!userData.id) return null;
  return userData;
}

async function verifyLineAuthCode(code, codeVerifier, redirectUri, env){
  const tokenRes = await fetch("https://api.line.me/oauth2/v2.1/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: env.LINE_CHANNEL_ID,
      client_secret: env.LINE_CHANNEL_SECRET,
      code_verifier: codeVerifier
    })
  });
  if(!tokenRes.ok) return null;
  const tokenData = await tokenRes.json();
  if(!tokenData.access_token) return null;

  const profileRes = await fetch("https://api.line.me/v2/profile", {
    headers: { "Authorization": `Bearer ${tokenData.access_token}` }
  });
  if(!profileRes.ok) return null;
  const profile = await profileRes.json();
  if(!profile.userId) return null;
  return profile;
}

async function verifyFacebookAuthCode(code, redirectUri, env){
  const tokenQuery = new URLSearchParams({
    client_id: env.FACEBOOK_APP_ID,
    client_secret: env.FACEBOOK_APP_SECRET,
    redirect_uri: redirectUri,
    code
  });
  const tokenRes = await fetch(`https://graph.facebook.com/v22.0/oauth/access_token?${tokenQuery.toString()}`);
  if(!tokenRes.ok) return null;
  const tokenData = await tokenRes.json();
  if(!tokenData.access_token) return null;

  const userRes = await fetch("https://graph.facebook.com/v22.0/me?fields=id", {
    headers: { "Authorization": `Bearer ${tokenData.access_token}` }
  });
  if(!userRes.ok) return null;
  const userData = await userRes.json();
  if(!userData.id) return null;
  return userData;
}

async function verifyGithubAuthCode(code, redirectUri, env){
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json"
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri
    })
  });
  if(!tokenRes.ok) return null;
  const tokenData = await tokenRes.json();
  if(!tokenData.access_token) return null;

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      "Authorization": `Bearer ${tokenData.access_token}`,
      "Accept": "application/vnd.github+json",
      "User-Agent": "s-typing"
    }
  });
  if(!userRes.ok) return null;
  const userData = await userRes.json();
  if(!userData.id) return null;
  return userData;
}

async function renameInRankings(env, sub, name, ghostKey){
  const cleanName = sanitizeRankingName(name);
  const calls = [];
  for(const mode of RANKING_MODES){
    for(const level of RANKING_LEVELS){
      const stub = env.RANKING.get(env.RANKING.idFromName(`${mode}:${level}`));
      calls.push(stub.fetch(new Request("https://internal/ranking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rename", sub, name: cleanName })
      })));
      calls.push(ghostAdminCall(env, mode, level, { action: "rename", pk: ghostKey, name: cleanName }));
    }
  }
  await Promise.allSettled(calls);
}

async function handleAuth(request, env){
  if(request.method === "OPTIONS"){
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  let body = {};
  try{
    body = await request.json();
  }catch(e){
    body = {};
  }

  const authId = env.USER_AUTH.idFromName("global");
  const authStub = env.USER_AUTH.get(authId);

  if(body.action === "login"){
    if(body.provider === "x"){
      const userData = await verifyXAuthCode(body.code, body.codeVerifier, body.redirectUri, env);
      if(!userData){
        return new Response(JSON.stringify({ error: "invalid auth code" }), { status: 401, headers: corsHeaders() });
      }
      const res = await authStub.fetch(new Request("https://internal/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveLogin", sub: `x:${userData.id}` })
      }));
      return new Response(await res.text(), { headers: corsHeaders() });
    }

    if(body.provider === "discord"){
      const userData = await verifyDiscordAuthCode(body.code, body.codeVerifier, body.redirectUri, env);
      if(!userData){
        return new Response(JSON.stringify({ error: "invalid auth code" }), { status: 401, headers: corsHeaders() });
      }
      const res = await authStub.fetch(new Request("https://internal/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveLogin", sub: `discord:${userData.id}` })
      }));
      return new Response(await res.text(), { headers: corsHeaders() });
    }

    if(body.provider === "line"){
      const userData = await verifyLineAuthCode(body.code, body.codeVerifier, body.redirectUri, env);
      if(!userData){
        return new Response(JSON.stringify({ error: "invalid auth code" }), { status: 401, headers: corsHeaders() });
      }
      const res = await authStub.fetch(new Request("https://internal/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveLogin", sub: `line:${userData.userId}` })
      }));
      return new Response(await res.text(), { headers: corsHeaders() });
    }

    if(body.provider === "facebook"){
      const userData = await verifyFacebookAuthCode(body.code, body.redirectUri, env);
      if(!userData){
        return new Response(JSON.stringify({ error: "invalid auth code" }), { status: 401, headers: corsHeaders() });
      }
      const res = await authStub.fetch(new Request("https://internal/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveLogin", sub: `facebook:${userData.id}` })
      }));
      return new Response(await res.text(), { headers: corsHeaders() });
    }

    if(body.provider === "github"){
      const userData = await verifyGithubAuthCode(body.code, body.redirectUri, env);
      if(!userData){
        return new Response(JSON.stringify({ error: "invalid auth code" }), { status: 401, headers: corsHeaders() });
      }
      const res = await authStub.fetch(new Request("https://internal/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolveLogin", sub: `github:${userData.id}` })
      }));
      return new Response(await res.text(), { headers: corsHeaders() });
    }

    const payload = await verifyGoogleIdToken(body.idToken, env.GOOGLE_CLIENT_ID);
    if(!payload){
      return new Response(JSON.stringify({ error: "invalid id token" }), { status: 401, headers: corsHeaders() });
    }
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "resolveLogin", sub: `google:${payload.sub}` })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "idRegisterStart" || body.action === "idLogin"){
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: body.action, id: body.id, password: body.password, ip })
    }));
    return new Response(await res.text(), { status: res.status, headers: corsHeaders() });
  }

  if(["emailRegisterStart", "emailResetStart", "emailVerify", "emailLogin"].includes(body.action)){
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: body.action, email: body.email, password: body.password, verifyToken: body.verifyToken, code: body.code, ip })
    }));
    return new Response(await res.text(), { status: res.status, headers: corsHeaders() });
  }

  if(body.action === "checkName"){
    const rejected = await rejectIfNameNotAllowed(env, body.name);
    if(rejected) return rejected;
    return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
  }

  if(body.action === "register"){
    const rejected = await rejectIfNameNotAllowed(env, body.name);
    if(rejected) return rejected;
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", pendingToken: body.pendingToken, name: body.name, guest: body.guest })
    }));
    return new Response(await res.text(), { status: res.status, headers: corsHeaders() });
  }

  if(body.action === "verify"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "verify", token: body.token })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "getHighScores"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "getHighScores", token: body.token })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "setHighScore"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setHighScore", token: body.token, mode: body.mode, level: body.level, score: body.score })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "renameGuest"){
    const rejected = await rejectIfNameNotAllowed(env, body.name);
    if(rejected) return rejected;
    const guestId = sanitizeGuestId(body.gid);
    if(guestId) await renameInRankings(env, `g:${guestId}`, body.name, `g:${guestId}`);
    return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
  }

  if(body.action === "setName"){
    const rejected = await rejectIfNameNotAllowed(env, body.name);
    if(rejected) return rejected;
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setName", token: body.token, name: body.name })
    }));
    const text = await res.text();
    if(res.ok){
      const session = await resolveUserSession(env, body.token);
      if(session) await renameInRankings(env, session.sub, JSON.parse(text).name, `u:${session.sub}`);
    }
    return new Response(text, { headers: corsHeaders() });
  }

  if(body.action === "setAvatar"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setAvatar", token: body.token, avatar: body.avatar })
    }));
    return new Response(await res.text(), { status: res.status, headers: corsHeaders() });
  }

  if(body.action === "setInputMode"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setInputMode", token: body.token, inputMode: body.inputMode })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "setDisplaySettings"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setDisplaySettings", token: body.token, showRomaji: body.showRomaji, showHiragana: body.showHiragana, romajiUppercase: body.romajiUppercase, showKeyboard: body.showKeyboard })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "addPlayRecord"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "addPlayRecord", token: body.token, mode: body.mode, level: body.level, accuracy: body.accuracy, speed: body.speed, miss: body.miss, score: body.score, matchType: body.matchType, result: body.result, opponent: body.opponent })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "getPlayRecords"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "getPlayRecords", token: body.token })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "syncTitles"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "syncTitles", token: body.token, ids: body.ids, selected: body.selected, counts: body.counts })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "keyStats"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "keyStats", token: body.token, delta: body.delta })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "logout"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "logout", token: body.token })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
}

const PLAY_LOG_MAX = 500;
const PLAY_LOG_PRUNE_EVERY = 50;

export class PlayLog {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.migrated = false;
    this.sinceLastPrune = 0;
    this.seq = 0;
  }

  async migrate(){
    if(this.migrated) return;
    this.migrated = true;
    const legacy = await this.state.storage.get("entries");
    if(!Array.isArray(legacy)) return;
    const base = Date.now();
    for(let i = 0; i < legacy.length; i += 128){
      const batch = {};
      legacy.slice(i, i + 128).forEach((entry, j) => {
        const order = legacy.length - (i + j);
        batch[`e:${String(entry.ts || base).padStart(15, "0")}:${String(order).padStart(6, "0")}`] = entry;
      });
      await this.state.storage.put(batch);
    }
    await this.state.storage.delete("entries");
  }

  entryKey(){
    this.seq = (this.seq + 1) % 1000000;
    return `e:${String(Date.now()).padStart(15, "0")}:${String(this.seq).padStart(6, "0")}${crypto.randomUUID().slice(0, 4)}`;
  }

  async prune(){
    const keys = await this.state.storage.list({ prefix: "e:", reverse: true, limit: PLAY_LOG_MAX + PLAY_LOG_PRUNE_EVERY * 2, allowConcurrency: true });
    const all = Array.from(keys.keys());
    const stale = all.slice(PLAY_LOG_MAX);
    for(let i = 0; i < stale.length; i += 128){
      await this.state.storage.delete(stale.slice(i, i + 128));
    }
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }

    if(body.action === "record"){
      await this.migrate();
      const name = sanitizeRankingName(body.name);
      const mode = String(body.mode || "");
      const level = String(body.level || "");
      const matchType = String(body.matchType || "solo");
      const opponent = String(body.opponent || "").trim().slice(0, 6);
      const ip = String(body.ip || "unknown").slice(0, 64);
      const userAgent = String(body.userAgent || "unknown").slice(0, 300);
      await this.state.storage.put(this.entryKey(), { name, mode, level, matchType, opponent, ip, userAgent, ts: Date.now() });
      this.sinceLastPrune += 1;
      if(this.sinceLastPrune >= PLAY_LOG_PRUNE_EVERY){
        this.sinceLastPrune = 0;
        await this.prune();
      }
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "list"){
      await this.migrate();
      const map = await this.state.storage.list({ prefix: "e:", reverse: true, limit: PLAY_LOG_MAX });
      return new Response(JSON.stringify({ entries: Array.from(map.values()) }), { headers: corsHeaders() });
    }

    if(body.action === "clear"){
      this.migrated = true;
      await this.state.storage.deleteAll();
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }
}

async function handlePlayLog(request, env){
  if(request.method === "OPTIONS"){
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  let body = {};
  try{
    body = await request.json();
  }catch(e){
    body = {};
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const userAgent = request.headers.get("User-Agent") || "unknown";
  const id = env.PLAY_LOG.idFromName("global");
  const stub = env.PLAY_LOG.get(id);
  const res = await stub.fetch(new Request("https://internal/playlog", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "record", name: body.name, mode: body.mode, level: body.level, matchType: body.matchType, opponent: body.opponent, ip, userAgent })
  }));
  return new Response(await res.text(), { headers: corsHeaders() });
}

const PRESENCE_ACTIVITIES = ["idle", "solo", "online", "friend", "ghost", "matching"];
const PRESENCE_PAGES = ["main", "event", "school"];
const PRESENCE_MODES = [...RANKING_MODES, "longtext"];
const PRESENCE_MAX_CLIENTS = 2000;
const PRESENCE_MAX_ADMINS = 10;
const PRESENCE_ADMIN_RECHECK_MS = 60000;
const PRESENCE_BROADCAST_MIN_MS = 1000;
const PRESENCE_MESSAGE_MAX = 512;

export class Presence {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.lastBroadcastAt = 0;
    this.broadcastTimer = null;
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request){
    const url = new URL(request.url);

    if(request.method === "POST" && url.pathname === "/presence-snapshot"){
      return new Response(JSON.stringify(this.buildSnapshot()), { headers: corsHeaders() });
    }

    if(request.headers.get("Upgrade") !== "websocket"){
      return new Response("expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if(url.pathname === "/admin-presence"){
      if(this.state.getWebSockets("admin").length >= PRESENCE_MAX_ADMINS){
        return new Response("too many admin connections", { status: 503 });
      }
      const protocols = String(request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map(p => p.trim());
      this.state.acceptWebSocket(server, ["admin"]);
      server.serializeAttachment({ kind: "admin", token: protocols[1] || "", lastCheck: Date.now() });
      try{
        server.send(JSON.stringify(this.buildSnapshot()));
      }catch(e){}
      await this.scheduleAdminRecheck();
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "admin-presence" } });
    }

    if(this.state.getWebSockets("client").length >= PRESENCE_MAX_CLIENTS){
      return new Response("too many connections", { status: 503 });
    }
    const now = Date.now();
    this.state.acceptWebSocket(server, ["client"]);
    server.serializeAttachment({
      kind: "client",
      id: Math.floor(Math.random() * 1000000000),
      ip: String(request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64),
      userAgent: String(request.headers.get("User-Agent") || "unknown").slice(0, 300),
      connectedAt: now,
      activity: "idle",
      mode: "",
      level: "",
      name: "GUEST",
      page: "main"
    });
    this.scheduleBroadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data){
    if(typeof data !== "string" || data.length > PRESENCE_MESSAGE_MAX) return;
    const entry = ws.deserializeAttachment();
    if(!entry || entry.kind !== "client") return;
    let msg;
    try{
      msg = JSON.parse(data);
    }catch(e){
      return;
    }
    if(!msg || msg.type !== "state") return;
    const activity = PRESENCE_ACTIVITIES.includes(msg.activity) ? msg.activity : "idle";
    const active = activity !== "idle";
    const mode = active && PRESENCE_MODES.includes(msg.mode) ? msg.mode : "";
    const level = active && RANKING_LEVELS.includes(msg.level) ? msg.level : "";
    const name = sanitizeRankingName(msg.name);
    const page = PRESENCE_PAGES.includes(msg.page) ? msg.page : "main";
    if(entry.activity === activity && entry.mode === mode && entry.level === level && entry.name === name && entry.page === page) return;
    entry.activity = activity;
    entry.mode = mode;
    entry.level = level;
    entry.name = name;
    entry.page = page;
    ws.serializeAttachment(entry);
    this.scheduleBroadcast();
  }

  webSocketClose(ws, code, reason, wasClean){
    try{
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    }catch(e){}
    this.scheduleBroadcast();
  }

  webSocketError(ws){
    try{
      ws.close(1011, "error");
    }catch(e){}
    this.scheduleBroadcast();
  }

  buildSnapshot(){
    const now = Date.now();
    const clients = [];
    for(const ws of this.state.getWebSockets("client")){
      const entry = ws.deserializeAttachment();
      if(!entry) continue;
      clients.push({
        id: entry.id,
        name: entry.name,
        activity: entry.activity,
        mode: entry.mode,
        level: entry.level,
        page: entry.page,
        ip: entry.ip,
        userAgent: entry.userAgent,
        connectedMs: now - entry.connectedAt
      });
    }
    return { type: "snapshot", clients };
  }

  scheduleBroadcast(){
    if(this.broadcastTimer) return;
    if(this.state.getWebSockets("admin").length === 0) return;
    const wait = Math.max(0, this.lastBroadcastAt + PRESENCE_BROADCAST_MIN_MS - Date.now());
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.broadcast();
    }, wait);
  }

  broadcast(){
    this.lastBroadcastAt = Date.now();
    const admins = this.state.getWebSockets("admin");
    if(admins.length === 0) return;
    const payload = JSON.stringify(this.buildSnapshot());
    for(const ws of admins){
      try{
        ws.send(payload);
      }catch(e){}
    }
  }

  async scheduleAdminRecheck(){
    const current = await this.state.storage.getAlarm();
    if(current === null){
      await this.state.storage.setAlarm(Date.now() + PRESENCE_ADMIN_RECHECK_MS);
    }
  }

  async alarm(){
    const admins = this.state.getWebSockets("admin");
    if(admins.length === 0) return;
    const now = Date.now();
    for(const ws of admins){
      const admin = ws.deserializeAttachment();
      if(!admin) continue;
      if(now - admin.lastCheck < PRESENCE_ADMIN_RECHECK_MS) continue;
      admin.lastCheck = now;
      ws.serializeAttachment(admin);
      await this.recheckAdmin(ws, admin);
    }
    if(this.state.getWebSockets("admin").length > 0){
      await this.state.storage.setAlarm(Date.now() + PRESENCE_ADMIN_RECHECK_MS);
    }
  }

  async recheckAdmin(ws, admin){
    let valid = true;
    try{
      const stub = this.env.ADMIN_AUTH.get(this.env.ADMIN_AUTH.idFromName("global"));
      const data = await adminAuthCall(stub, { action: "verify", token: admin.token });
      valid = Boolean(data.valid);
    }catch(e){
      return;
    }
    if(valid) return;
    try{
      ws.close(4401, "unauthorized");
    }catch(e){}
  }
}

async function handleAdminPresence(request, env){
  if(request.headers.get("Upgrade") !== "websocket"){
    return new Response("expected websocket", { status: 426 });
  }
  if(!env.PRESENCE){
    return new Response("presence not configured", { status: 503 });
  }
  const protocols = String(request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map(p => p.trim());
  const token = protocols[0] === "admin-presence" ? protocols[1] || "" : "";
  if(!token){
    return new Response("unauthorized", { status: 401 });
  }
  const authStub = env.ADMIN_AUTH.get(env.ADMIN_AUTH.idFromName("global"));
  const verified = await adminAuthCall(authStub, { action: "verify", token });
  if(!verified.valid){
    return new Response("unauthorized", { status: 401 });
  }
  const stub = env.PRESENCE.get(env.PRESENCE.idFromName("global"));
  return stub.fetch(request);
}

const ADMIN_TOKEN_TTL_MS = 30 * 60 * 1000;
const ADMIN_MAX_ATTEMPTS = 5;
const ADMIN_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_LOCK_MS = 15 * 60 * 1000;
const ADMIN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const ADMIN_MAX_CHALLENGES = 50;
const ADMIN_MAX_CREDENTIALS = 10;

function b64urlEncode(bytes){
  const arr = new Uint8Array(bytes);
  let bin = "";
  for(let i = 0; i < arr.length; i++){
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str){
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++){
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays){
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for(const a of arrays){
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function sha256(data){
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

function bytesEqual(a, b){
  if(a.length !== b.length) return false;
  let diff = 0;
  for(let i = 0; i < a.length; i++){
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function secretEquals(a, b){
  const ha = await sha256(new TextEncoder().encode(String(a || "")));
  const hb = await sha256(new TextEncoder().encode(String(b || "")));
  return bytesEqual(ha, hb);
}

function cborDecode(bytes, start){
  let pos = start || 0;

  function readLen(info){
    if(info < 24) return info;
    if(info === 24){
      const v = bytes[pos];
      pos += 1;
      return v;
    }
    if(info === 25){
      const v = (bytes[pos] << 8) | bytes[pos + 1];
      pos += 2;
      return v;
    }
    if(info === 26){
      const v = bytes[pos] * 16777216 + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3];
      pos += 4;
      return v;
    }
    throw new Error("unsupported cbor length");
  }

  function read(){
    const initial = bytes[pos];
    pos += 1;
    const major = initial >> 5;
    const info = initial & 31;
    if(major === 0) return readLen(info);
    if(major === 1) return -1 - readLen(info);
    if(major === 2){
      const len = readLen(info);
      const v = bytes.slice(pos, pos + len);
      pos += len;
      return v;
    }
    if(major === 3){
      const len = readLen(info);
      const v = new TextDecoder().decode(bytes.slice(pos, pos + len));
      pos += len;
      return v;
    }
    if(major === 4){
      const len = readLen(info);
      const arr = [];
      for(let i = 0; i < len; i++){
        arr.push(read());
      }
      return arr;
    }
    if(major === 5){
      const len = readLen(info);
      const map = new Map();
      for(let i = 0; i < len; i++){
        const k = read();
        const v = read();
        map.set(k, v);
      }
      return map;
    }
    if(major === 7){
      if(info === 20) return false;
      if(info === 21) return true;
      if(info === 22) return null;
    }
    throw new Error("unsupported cbor type");
  }

  const value = read();
  return { value, end: pos };
}

function coseToCredentialKey(cose){
  if(!(cose instanceof Map)) return null;
  const kty = cose.get(1);
  const alg = cose.get(3);
  if(kty === 2 && alg === -7 && cose.get(-1) === 1){
    const x = cose.get(-2);
    const y = cose.get(-3);
    if(!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) return null;
    return { alg: -7, jwk: { kty: "EC", crv: "P-256", x: b64urlEncode(x), y: b64urlEncode(y), ext: true } };
  }
  if(kty === 3 && alg === -257){
    const n = cose.get(-1);
    const e = cose.get(-2);
    if(!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) return null;
    return { alg: -257, jwk: { kty: "RSA", alg: "RS256", n: b64urlEncode(n), e: b64urlEncode(e), ext: true } };
  }
  return null;
}

function derToRawEcdsa(der){
  let pos = 0;
  if(der[pos++] !== 0x30) throw new Error("bad signature");
  let seqLen = der[pos++];
  if(seqLen & 0x80){
    const n = seqLen & 0x7f;
    seqLen = 0;
    for(let i = 0; i < n; i++){
      seqLen = (seqLen << 8) | der[pos++];
    }
  }
  function readInt(){
    if(der[pos++] !== 0x02) throw new Error("bad signature");
    const len = der[pos++];
    let int = der.slice(pos, pos + len);
    pos += len;
    while(int.length > 32 && int[0] === 0){
      int = int.slice(1);
    }
    if(int.length > 32) throw new Error("bad signature");
    const out = new Uint8Array(32);
    out.set(int, 32 - int.length);
    return out;
  }
  const r = readInt();
  const s = readInt();
  return concatBytes(r, s);
}

function parseAuthData(authData){
  if(authData.length < 37) throw new Error("bad authenticator data");
  return {
    rpIdHash: authData.slice(0, 32),
    flags: authData[32],
    signCount: ((authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36]) >>> 0
  };
}

function parseClientData(clientDataBytes, expectedType, env){
  const clientData = JSON.parse(new TextDecoder().decode(clientDataBytes));
  if(clientData.type !== expectedType) return null;
  if(clientData.origin !== env.ADMIN_ORIGIN) return null;
  if(clientData.crossOrigin === true) return null;
  if(typeof clientData.challenge !== "string") return null;
  return clientData;
}

async function verifyAssertionSignature(credential, signedData, signature){
  if(credential.alg === -7){
    const key = await crypto.subtle.importKey("jwk", credential.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRawEcdsa(signature), signedData);
  }
  if(credential.alg === -257){
    const key = await crypto.subtle.importKey("jwk", credential.jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signedData);
  }
  return false;
}

export class AdminAuth {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.tokens = null;
    this.attempts = null;
    this.credentials = null;
    this.challenges = null;
  }

  async load(){
    if(this.tokens && this.attempts && this.credentials && this.challenges) return;
    const stored = await this.state.storage.get(["tokens", "attempts", "credentials", "challenges"]);
    this.tokens = stored.get("tokens") || {};
    this.attempts = stored.get("attempts") || {};
    this.credentials = stored.get("credentials") || {};
    this.challenges = stored.get("challenges") || {};
  }

  pruneExpired(){
    const now = Date.now();
    for(const token of Object.keys(this.tokens)){
      if(this.tokens[token] < now){
        delete this.tokens[token];
      }
    }
    for(const challenge of Object.keys(this.challenges)){
      if(this.challenges[challenge] < now){
        delete this.challenges[challenge];
      }
    }
    for(const ip of Object.keys(this.attempts)){
      const entry = this.attempts[ip];
      if(entry.lockUntil && entry.lockUntil < now){
        delete this.attempts[ip];
        continue;
      }
      if(!entry.lockUntil && entry.firstFailAt < now - ADMIN_ATTEMPT_WINDOW_MS){
        delete this.attempts[ip];
      }
    }
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    await this.load();
    this.pruneExpired();

    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }

    if(body.action === "checkLock"){
      const entry = this.attempts[body.ip];
      const now = Date.now();
      if(entry && entry.lockUntil && entry.lockUntil > now){
        return new Response(JSON.stringify({ locked: true, retryAfterSeconds: Math.ceil((entry.lockUntil - now) / 1000) }), { headers: corsHeaders() });
      }
      return new Response(JSON.stringify({ locked: false }), { headers: corsHeaders() });
    }

    if(body.action === "recordFailure"){
      const now = Date.now();
      const entry = this.attempts[body.ip] || { count: 0, firstFailAt: now, lockUntil: 0 };
      if(now - entry.firstFailAt > ADMIN_ATTEMPT_WINDOW_MS){
        entry.count = 0;
        entry.firstFailAt = now;
      }
      entry.count += 1;
      if(entry.count >= ADMIN_MAX_ATTEMPTS){
        entry.lockUntil = now + ADMIN_LOCK_MS;
      }
      this.attempts[body.ip] = entry;
      await this.state.storage.put("attempts", this.attempts);
      return new Response(JSON.stringify({ locked: Boolean(entry.lockUntil) }), { headers: corsHeaders() });
    }

    if(body.action === "resetAttempts"){
      delete this.attempts[body.ip];
      await this.state.storage.put("attempts", this.attempts);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "issue"){
      const token = crypto.randomUUID();
      this.tokens[token] = Date.now() + ADMIN_TOKEN_TTL_MS;
      await this.state.storage.put("tokens", this.tokens);
      return new Response(JSON.stringify({ token }), { headers: corsHeaders() });
    }

    if(body.action === "verify"){
      const valid = Boolean(body.token && this.tokens[body.token] && this.tokens[body.token] >= Date.now());
      return new Response(JSON.stringify({ valid }), { headers: corsHeaders() });
    }

    if(body.action === "listCredentialIds"){
      return new Response(JSON.stringify({ ids: Object.keys(this.credentials) }), { headers: corsHeaders() });
    }

    if(body.action === "getCredential"){
      const credential = typeof body.id === "string" ? this.credentials[body.id] || null : null;
      return new Response(JSON.stringify({ credential }), { headers: corsHeaders() });
    }

    if(body.action === "saveCredential"){
      const credential = body.credential;
      if(!credential || typeof credential.id !== "string"){
        return new Response(JSON.stringify({ error: "invalid credential" }), { status: 400, headers: corsHeaders() });
      }
      if(!this.credentials[credential.id] && Object.keys(this.credentials).length >= ADMIN_MAX_CREDENTIALS){
        return new Response(JSON.stringify({ error: "too many credentials" }), { status: 400, headers: corsHeaders() });
      }
      this.credentials[credential.id] = credential;
      await this.state.storage.put("credentials", this.credentials);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "updateSignCount"){
      if(this.credentials[body.id]){
        this.credentials[body.id].signCount = body.signCount;
        this.credentials[body.id].lastUsedAt = Date.now();
        await this.state.storage.put("credentials", this.credentials);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "listCredentials"){
      const list = Object.keys(this.credentials).map(id => {
        const c = this.credentials[id];
        return {
          id,
          label: c.label || "不明な端末",
          createdAt: c.createdAt || 0,
          lastUsedAt: c.lastUsedAt || 0
        };
      });
      list.sort((a, b) => b.createdAt - a.createdAt);
      return new Response(JSON.stringify({ credentials: list }), { headers: corsHeaders() });
    }

    if(body.action === "deleteCredential"){
      if(typeof body.id !== "string" || !this.credentials[body.id]){
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: corsHeaders() });
      }
      if(Object.keys(this.credentials).length <= 1){
        return new Response(JSON.stringify({ error: "last_credential" }), { status: 400, headers: corsHeaders() });
      }
      delete this.credentials[body.id];
      await this.state.storage.put("credentials", this.credentials);
      return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
    }

    if(body.action === "newChallenge"){
      const challenge = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
      this.challenges[challenge] = Date.now() + ADMIN_CHALLENGE_TTL_MS;
      const keys = Object.keys(this.challenges);
      if(keys.length > ADMIN_MAX_CHALLENGES){
        keys.sort((a, b) => this.challenges[a] - this.challenges[b]);
        for(const key of keys.slice(0, keys.length - ADMIN_MAX_CHALLENGES)){
          delete this.challenges[key];
        }
      }
      await this.state.storage.put("challenges", this.challenges);
      return new Response(JSON.stringify({ challenge }), { headers: corsHeaders() });
    }

    if(body.action === "takeChallenge"){
      const valid = Boolean(body.challenge && this.challenges[body.challenge] && this.challenges[body.challenge] >= Date.now());
      if(valid){
        delete this.challenges[body.challenge];
        await this.state.storage.put("challenges", this.challenges);
      }
      return new Response(JSON.stringify({ valid }), { headers: corsHeaders() });
    }

    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }
}

function describeDevice(ua){
  const s = String(ua || "");
  let os = "不明なOS";
  if(/iPhone/.test(s)) os = "iPhone";
  else if(/iPad/.test(s)) os = "iPad";
  else if(/Android/.test(s)) os = "Android";
  else if(/Windows/.test(s)) os = "Windows";
  else if(/Mac OS X|Macintosh/.test(s)) os = "Mac";
  else if(/CrOS/.test(s)) os = "ChromeOS";
  else if(/Linux/.test(s)) os = "Linux";
  let browser = "不明なブラウザ";
  if(/Edg\//.test(s)) browser = "Edge";
  else if(/OPR\/|Opera/.test(s)) browser = "Opera";
  else if(/SamsungBrowser/.test(s)) browser = "Samsung Internet";
  else if(/Firefox|FxiOS/.test(s)) browser = "Firefox";
  else if(/Chrome|CriOS/.test(s)) browser = "Chrome";
  else if(/Safari/.test(s)) browser = "Safari";
  return `${os} / ${browser}`;
}

async function adminAuthCall(stub, payload){
  const res = await stub.fetch(new Request("https://internal/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }));
  return res.json();
}

function adminJson(data, status){
  return new Response(JSON.stringify(data), { status: status || 200, headers: corsHeaders() });
}

async function handlePasskeyAdmin(body, request, env, authStub){
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  if(!env.ADMIN_RP_ID || !env.ADMIN_ORIGIN){
    return adminJson({ error: "passkey_not_configured" }, 500);
  }

  async function lockedResponse(){
    const lock = await adminAuthCall(authStub, { action: "checkLock", ip });
    if(lock.locked){
      return adminJson({ error: "locked", retryAfterSeconds: lock.retryAfterSeconds }, 429);
    }
    return null;
  }

  async function fail(){
    await adminAuthCall(authStub, { action: "recordFailure", ip });
    return adminJson({ error: "unauthorized" }, 401);
  }

  if(body.action === "authOptions"){
    const locked = await lockedResponse();
    if(locked) return locked;
    const list = await adminAuthCall(authStub, { action: "listCredentialIds" });
    if(list.ids.length === 0){
      return adminJson({ hasCredentials: false });
    }
    const issued = await adminAuthCall(authStub, { action: "newChallenge" });
    return adminJson({ hasCredentials: true, challenge: issued.challenge, rpId: env.ADMIN_RP_ID, allowCredentials: list.ids });
  }

  if(body.action === "login"){
    const locked = await lockedResponse();
    if(locked) return locked;
    try{
      const cred = body.credential;
      const clientDataBytes = b64urlDecode(cred.response.clientDataJSON);
      const clientData = parseClientData(clientDataBytes, "webauthn.get", env);
      if(!clientData) return fail();
      const taken = await adminAuthCall(authStub, { action: "takeChallenge", challenge: clientData.challenge });
      if(!taken.valid) return fail();
      const stored = await adminAuthCall(authStub, { action: "getCredential", id: cred.id });
      if(!stored.credential) return fail();
      const authData = b64urlDecode(cred.response.authenticatorData);
      const parsed = parseAuthData(authData);
      const expectedRpIdHash = await sha256(new TextEncoder().encode(env.ADMIN_RP_ID));
      if(!bytesEqual(parsed.rpIdHash, expectedRpIdHash)) return fail();
      if(!(parsed.flags & 0x01) || !(parsed.flags & 0x04)) return fail();
      const clientDataHash = await sha256(clientDataBytes);
      const signedData = concatBytes(authData, clientDataHash);
      const signature = b64urlDecode(cred.response.signature);
      const ok = await verifyAssertionSignature(stored.credential, signedData, signature);
      if(!ok) return fail();
      const previous = stored.credential.signCount || 0;
      if((previous !== 0 || parsed.signCount !== 0) && parsed.signCount <= previous) return fail();
      await adminAuthCall(authStub, { action: "updateSignCount", id: cred.id, signCount: parsed.signCount });
    }catch(e){
      return fail();
    }
    await adminAuthCall(authStub, { action: "resetAttempts", ip });
    const issued = await adminAuthCall(authStub, { action: "issue" });
    return adminJson({ token: issued.token });
  }

  if(body.action === "registerOptions" || body.action === "register"){
    let authorized = false;
    if(body.token){
      const verified = await adminAuthCall(authStub, { action: "verify", token: body.token });
      authorized = Boolean(verified.valid);
    }
    let viaSetup = false;
    if(!authorized){
      const locked = await lockedResponse();
      if(locked) return locked;
      const list = await adminAuthCall(authStub, { action: "listCredentialIds" });
      if(list.ids.length === 0 && env.ADMIN_SETUP_CODE && await secretEquals(body.setupCode, env.ADMIN_SETUP_CODE)){
        authorized = true;
        viaSetup = true;
      }
    }
    if(!authorized) return fail();

    if(body.action === "registerOptions"){
      const list = await adminAuthCall(authStub, { action: "listCredentialIds" });
      const issued = await adminAuthCall(authStub, { action: "newChallenge" });
      return adminJson({
        publicKey: {
          challenge: issued.challenge,
          rp: { id: env.ADMIN_RP_ID, name: "Simple Typing Admin" },
          user: { id: b64urlEncode(new TextEncoder().encode("admin")), name: "admin", displayName: "admin" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          excludeCredentials: list.ids.map(id => ({ id })),
          attestation: "none",
          timeout: 60000
        }
      });
    }

    try{
      const cred = body.credential;
      const clientDataBytes = b64urlDecode(cred.response.clientDataJSON);
      const clientData = parseClientData(clientDataBytes, "webauthn.create", env);
      if(!clientData) return adminJson({ error: "invalid_credential" }, 400);
      const taken = await adminAuthCall(authStub, { action: "takeChallenge", challenge: clientData.challenge });
      if(!taken.valid) return adminJson({ error: "invalid_credential" }, 400);
      const attestation = cborDecode(b64urlDecode(cred.response.attestationObject), 0).value;
      const authData = attestation.get("authData");
      const parsed = parseAuthData(authData);
      const expectedRpIdHash = await sha256(new TextEncoder().encode(env.ADMIN_RP_ID));
      if(!bytesEqual(parsed.rpIdHash, expectedRpIdHash)) return adminJson({ error: "invalid_credential" }, 400);
      if(!(parsed.flags & 0x01) || !(parsed.flags & 0x04) || !(parsed.flags & 0x40)) return adminJson({ error: "invalid_credential" }, 400);
      let offset = 37 + 16;
      const credIdLength = (authData[offset] << 8) | authData[offset + 1];
      offset += 2;
      const credId = authData.slice(offset, offset + credIdLength);
      offset += credIdLength;
      const key = coseToCredentialKey(cborDecode(authData, offset).value);
      if(!key) return adminJson({ error: "unsupported_key" }, 400);
      const saved = await adminAuthCall(authStub, {
        action: "saveCredential",
        credential: {
          id: b64urlEncode(credId),
          alg: key.alg,
          jwk: key.jwk,
          signCount: parsed.signCount,
          createdAt: Date.now(),
          lastUsedAt: 0,
          label: describeDevice(request.headers.get("User-Agent"))
        }
      });
      if(saved.error) return adminJson({ error: saved.error }, 400);
    }catch(e){
      return adminJson({ error: "invalid_credential" }, 400);
    }

    if(viaSetup){
      const issued = await adminAuthCall(authStub, { action: "issue" });
      return adminJson({ ok: true, token: issued.token });
    }
    return adminJson({ ok: true });
  }

  return null;
}

const CONTACT_MAX = 500;
const CONTACT_PER_HOUR = 5;
const CONTACT_TYPES = ["opinion", "bug", "delete", "other"];
const CONTACT_TARGETS = ["account", "ranking", "ghost", "other"];

export class ContactBox {
  constructor(state){
    this.state = state;
    this.hits = new Map();
  }

  async fetch(request){
    const body = await request.json();
    const storage = this.state.storage;

    if(body.action === "add"){
      const now = Date.now();
      const recent = (this.hits.get(body.ip) || []).filter(t => now - t < 3600000);
      if(recent.length >= CONTACT_PER_HOUR) return adminJson({ error: "too_many" }, 429);
      recent.push(now);
      this.hits.set(body.ip, recent);
      const id = `c:${now}:${crypto.randomUUID()}`;
      await storage.put(id, { id, time: now, ...body.entry });
      const all = await storage.list({ prefix: "c:" });
      if(all.size > CONTACT_MAX){
        await storage.delete([...all.keys()].slice(0, Math.min(all.size - CONTACT_MAX, 128)));
      }
      return adminJson({ ok: true });
    }

    if(body.action === "list"){
      const all = await storage.list({ prefix: "c:", reverse: true });
      return adminJson({ contacts: [...all.values()] });
    }

    if(body.action === "delete"){
      const id = String(body.id || "");
      if(id.startsWith("c:")) await storage.delete(id);
      return adminJson({ ok: true });
    }

    return adminJson({ error: "unknown action" }, 400);
  }
}

function contactStub(env){
  return env.CONTACT_BOX.get(env.CONTACT_BOX.idFromName("global"));
}

function contactCall(env, payload){
  return contactStub(env).fetch(new Request("https://internal/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }));
}

async function handleContact(request, env){
  if(request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if(request.method !== "POST") return adminJson({ error: "method_not_allowed" }, 405);
  if(!env.CONTACT_BOX || !env.TURNSTILE_SECRET) return adminJson({ error: "not_configured" }, 500);

  let body;
  try{
    body = await request.json();
  }catch(e){
    return adminJson({ error: "invalid" }, 400);
  }

  const text = (v, max) => String(v || "").trim().slice(0, max);
  const entry = {
    type: text(body && body.type, 10),
    message: text(body && body.message, 2000),
    name: text(body && body.name, 20),
    login: text(body && body.login, 20),
    account: text(body && body.account, 100),
    email: text(body && body.email, 100)
  };
  if(entry.type === "delete"){
    entry.targets = (Array.isArray(body.targets) ? body.targets : []).filter(v => CONTACT_TARGETS.includes(v));
    if(!entry.targets.length) return adminJson({ error: "invalid" }, 400);
  }
  if(entry.type === "bug"){
    entry.screen = text(body.screen, 50);
    for(const key of ["device", "symptom", "situation", "frequency"]){
      entry[key] = text(body[key], key === "situation" ? 1000 : 50);
      if(!entry[key]) return adminJson({ error: "invalid" }, 400);
    }
  }
  const isDelete = entry.type === "delete";
  if(!CONTACT_TYPES.includes(entry.type) || (!entry.message && (!isDelete || entry.targets.includes("other")))) return adminJson({ error: "invalid" }, 400);
  if(isDelete && (!entry.name || !entry.login || !entry.email)) return adminJson({ error: "invalid" }, 400);
  if(entry.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry.email)) return adminJson({ error: "invalid" }, 400);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const check = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: String(body.turnstile || ""), remoteip: ip })
  });
  const result = await check.json();
  if(!result.success || result.action !== "contact") return adminJson({ error: "robot_check_failed" }, 403);

  const res = await contactCall(env, { action: "add", ip, entry });
  return new Response(res.body, { status: res.status, headers: corsHeaders() });
}

function ghostAdminCall(env, mode, level, payload){
  const stub = env.GHOST_BANK.get(env.GHOST_BANK.idFromName(`${mode}:${level}`));
  return stub.fetch(new Request("https://internal/ghost", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }));
}

async function handleAdmin(request, env){
  if(request.method === "OPTIONS"){
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  let body = {};
  if(request.method === "POST"){
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }
  } else {
    const url = new URL(request.url);
    body = {
      token: url.searchParams.get("token"),
      action: url.searchParams.get("action") || "list"
    };
  }

  const authId = env.ADMIN_AUTH.idFromName("global");
  const authStub = env.ADMIN_AUTH.get(authId);

  if(request.method === "POST"){
    const passkeyResponse = await handlePasskeyAdmin(body, request, env, authStub);
    if(passkeyResponse) return passkeyResponse;
  }

  const verifyRes = await authStub.fetch(new Request("https://internal/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "verify", token: body.token })
  }));
  const verifyData = await verifyRes.json();
  if(!verifyData.valid){
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: corsHeaders() });
  }

  if(body.action === "listContacts" || body.action === "deleteContact"){
    const action = body.action === "listContacts" ? "list" : "delete";
    const res = await contactCall(env, { action, id: body.id });
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "listGhosts" || body.action === "deleteGhost"){
    if(!isValidModeLevel(body.mode, body.level)) return adminJson({ error: "invalid" }, 400);
    const action = body.action === "listGhosts" ? "adminList" : "removeById";
    const res = await ghostAdminCall(env, body.mode, body.level, { action, id: body.id });
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "deleteGhostByName"){
    let removed = 0;
    for(const mode of RANKING_MODES){
      for(const level of RANKING_LEVELS){
        const res = await ghostAdminCall(env, mode, level, { action: "removeByName", name: String(body.name || "") });
        removed += (await res.json()).removed || 0;
      }
    }
    return adminJson({ removed });
  }

  if(body.action === "listPasskeys"){
    const data = await adminAuthCall(authStub, { action: "listCredentials" });
    return new Response(JSON.stringify(data), { headers: corsHeaders() });
  }

  if(body.action === "deletePasskey"){
    const res = await authStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "deleteCredential", id: body.id })
    }));
    return new Response(await res.text(), { status: res.status, headers: corsHeaders() });
  }

  if(body.action === "list" || !body.action){
    const result = {};
    for(const mode of RANKING_MODES){
      for(const level of RANKING_LEVELS){
        const id = env.RANKING.idFromName(`${mode}:${level}`);
        const stub = env.RANKING.get(id);
        const res = await stub.fetch(new Request(`https://internal/ranking?period=${normalizePeriod(body.period)}`, { method: "GET" }));
        result[`${mode}:${level}`] = await res.json();
      }
    }
    return new Response(JSON.stringify(result), { headers: corsHeaders() });
  }

  if(body.action === "delete"){
    const { mode, level, score } = body;
    const id = env.RANKING.idFromName(`${mode}:${level}`);
    const stub = env.RANKING.get(id);
    const res = await stub.fetch(new Request("https://internal/ranking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", score, period: body.period })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "clear"){
    const { mode, level } = body;
    const id = env.RANKING.idFromName(`${mode}:${level}`);
    const stub = env.RANKING.get(id);
    const res = await stub.fetch(new Request("https://internal/ranking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clear", period: body.period })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "getEventMode"){
    const eventId = env.EVENT_SETTINGS.idFromName("global");
    const eventStub = env.EVENT_SETTINGS.get(eventId);
    const res = await eventStub.fetch(new Request("https://internal/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get" })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "setEventMode"){
    eventCache = null;
    const { enabled, month, combos, notice } = body;
    const eventId = env.EVENT_SETTINGS.idFromName("global");
    const eventStub = env.EVENT_SETTINGS.get(eventId);
    const res = await eventStub.fetch(new Request("https://internal/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set", enabled, month, combos, notice })
    }));
    eventCache = null;
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "getEventArchive"){
    const { month } = body;
    const result = {};
    for(const mode of RANKING_MODES){
      for(const level of RANKING_LEVELS){
        const id = env.RANKING.idFromName(`${mode}:${level}`);
        const stub = env.RANKING.get(id);
        const res = await stub.fetch(new Request("https://internal/ranking", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "getMonthRanking", month })
        }));
        const data = await res.json();
        result[`${mode}:${level}`] = data.top20 || [];
      }
    }
    return new Response(JSON.stringify(result), { headers: corsHeaders() });
  }

  if(body.action === "clearMonthRanking"){
    const { mode, level, month } = body;
    const id = env.RANKING.idFromName(`${mode}:${level}`);
    const stub = env.RANKING.get(id);
    const res = await stub.fetch(new Request("https://internal/ranking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clearMonthRanking", month })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "deleteMonthRanking"){
    const { mode, level, month, score } = body;
    const id = env.RANKING.idFromName(`${mode}:${level}`);
    const stub = env.RANKING.get(id);
    const res = await stub.fetch(new Request("https://internal/ranking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "deleteMonthRanking", month, score })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "listUsers"){
    const userAuthId = env.USER_AUTH.idFromName("global");
    const userAuthStub = env.USER_AUTH.get(userAuthId);
    const res = await userAuthStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "listUsers" })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "deleteUser"){
    const { sub } = body;
    const userAuthId = env.USER_AUTH.idFromName("global");
    const userAuthStub = env.USER_AUTH.get(userAuthId);
    const res = await userAuthStub.fetch(new Request("https://internal/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "deleteUser", sub })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "presenceSnapshot"){
    if(!env.PRESENCE){
      return new Response(JSON.stringify({ error: "presence_not_configured" }), { status: 503, headers: corsHeaders() });
    }
    const presenceStub = env.PRESENCE.get(env.PRESENCE.idFromName("global"));
    const presenceRes = await presenceStub.fetch(new Request("https://internal/presence-snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "snapshot" })
    }));
    return new Response(await presenceRes.text(), { headers: corsHeaders() });
  }

  if(body.action === "listPlayLog"){
    const id = env.PLAY_LOG.idFromName("global");
    const stub = env.PLAY_LOG.get(id);
    const res = await stub.fetch(new Request("https://internal/playlog", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "clearPlayLog"){
    const id = env.PLAY_LOG.idFromName("global");
    const stub = env.PLAY_LOG.get(id);
    const res = await stub.fetch(new Request("https://internal/playlog", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clear" })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "listInviteCodes"){
    const regId = env.FRIEND_REGISTRY.idFromName("global");
    const regStub = env.FRIEND_REGISTRY.get(regId);
    const res = await regStub.fetch(new Request("https://internal/registry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" })
    }));
    return new Response(await res.text(), { headers: corsHeaders() });
  }

  if(body.action === "deleteInviteCode"){
    const { code } = body;
    const roomId = env.FRIEND_ROOM.idFromName(code);
    const roomStub = env.FRIEND_ROOM.get(roomId);
    try{
      await roomStub.fetch(new Request("https://internal/friend-room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close" })
      }));
    }catch(e){}
    const regId = env.FRIEND_REGISTRY.idFromName("global");
    const regStub = env.FRIEND_REGISTRY.get(regId);
    await regStub.fetch(new Request("https://internal/registry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "unregister", code })
    }));
    return new Response(JSON.stringify({ ok: true }), { headers: corsHeaders() });
  }

  return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
}

const GHOST_RUN_MAX_MS = 106000;
const GHOST_RECENT_MAX = 300;
const GHOST_TOP_MAX = 30;
const GHOST_LIST_SIZE = 10;
const GHOST_SEARCH_SIZE = 20;
const GHOST_QUERY_MAX = 12;
const GHOST_MAX_WORDS = 300;
const GHOST_MAX_MISSES = 300;
const GHOST_MIN_WORDS = 3;
const GHOST_MIN_GAP_MS = 40;
const GHOST_RATE_MAX = 30;
const GHOST_RATE_WINDOW_MS = 10 * 60 * 1000;
const GHOST_INTERVAL_CAP_MS = 2000;
const GHOST_RECOVER_CAP_MS = 3000;
const GHOST_PROFILE_PAIR_MAX = 60;
const GHOST_PROFILE_DECAY_AT = 4000;
const GHOST_PROFILE_MIN_KEYS = 80;
const GHOST_KEY_RE = /^[a-z-]$/;
const GHOST_PAIR_RE = /^[a-z-]>[a-z-]$/;
const GHOST_KINDS = ["near", "strong", "top", "learned", "id"];

function sanitizeGhostTimes(raw, maxLen, minGap){
  if(!Array.isArray(raw) || raw.length > maxLen) return null;
  const out = [];
  let prev = -minGap;
  for(const value of raw){
    const n = Math.round(Number(value));
    if(!Number.isFinite(n) || n < 0 || n > GHOST_RUN_MAX_MS) return null;
    if(n < prev + minGap) continue;
    out.push(n);
    prev = n;
  }
  return out;
}

function clampInt(value, min, max){
  const n = Math.round(Number(value));
  if(!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function sanitizeGhostKeys(raw){
  const out = {};
  if(!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for(const key of Object.keys(raw).slice(0, 40)){
    if(!GHOST_KEY_RE.test(key)) continue;
    const v = raw[key];
    if(!v || typeof v !== "object") continue;
    const n = clampInt(v.n, 0, 2000);
    if(n === 0) continue;
    const m = clampInt(v.m, 0, n);
    const c = clampInt(v.c, 0, n);
    const s = clampInt(v.s, 0, c * GHOST_INTERVAL_CAP_MS);
    const q = clampInt(v.q, 0, c * GHOST_INTERVAL_CAP_MS * GHOST_INTERVAL_CAP_MS);
    out[key] = { n, m, c, s, q };
  }
  return out;
}

function sanitizeGhostPairs(raw){
  const out = {};
  if(!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for(const key of Object.keys(raw).slice(0, 120)){
    if(!GHOST_PAIR_RE.test(key)) continue;
    const c = clampInt(raw[key], 0, 2000);
    if(c > 0) out[key] = c;
  }
  return out;
}

function sanitizeGhostTiming(raw, cap){
  if(!raw || typeof raw !== "object") return { n: 0, s: 0 };
  const n = clampInt(raw.n, 0, 2000);
  const s = clampInt(raw.s, 0, n * cap);
  return { n, s };
}

function emptyGhostProfile(){
  return { k: {}, p: {}, f: { n: 0, s: 0 }, r: { n: 0, s: 0 }, runs: 0, best: 0, name: "", updatedAt: 0 };
}

function ghostProfileTotal(profile){
  let total = 0;
  for(const key of Object.keys(profile.k)) total += profile.k[key].c;
  return total;
}

function decayGhostProfile(profile){
  const half = (n) => Math.floor(n / 2);
  for(const key of Object.keys(profile.k)){
    const e = profile.k[key];
    profile.k[key] = { n: half(e.n), m: half(e.m), c: half(e.c), s: half(e.s), q: half(e.q) };
    if(profile.k[key].n === 0) delete profile.k[key];
  }
  for(const key of Object.keys(profile.p)){
    profile.p[key] = half(profile.p[key]);
    if(profile.p[key] === 0) delete profile.p[key];
  }
  profile.f = { n: half(profile.f.n), s: half(profile.f.s) };
  profile.r = { n: half(profile.r.n), s: half(profile.r.s) };
}

function mergeGhostProfile(profile, delta){
  for(const key of Object.keys(delta.k)){
    const d = delta.k[key];
    const base = profile.k[key] || { n: 0, m: 0, c: 0, s: 0, q: 0 };
    profile.k[key] = { n: base.n + d.n, m: base.m + d.m, c: base.c + d.c, s: base.s + d.s, q: base.q + d.q };
  }
  for(const key of Object.keys(delta.p)){
    profile.p[key] = (profile.p[key] || 0) + delta.p[key];
  }
  const pairKeys = Object.keys(profile.p);
  if(pairKeys.length > GHOST_PROFILE_PAIR_MAX){
    pairKeys.sort((a, b) => profile.p[b] - profile.p[a]);
    const kept = {};
    for(const key of pairKeys.slice(0, GHOST_PROFILE_PAIR_MAX)) kept[key] = profile.p[key];
    profile.p = kept;
  }
  profile.f = { n: profile.f.n + delta.f.n, s: profile.f.s + delta.f.s };
  profile.r = { n: profile.r.n + delta.r.n, s: profile.r.s + delta.r.s };
  if(ghostProfileTotal(profile) > GHOST_PROFILE_DECAY_AT) decayGhostProfile(profile);
}

function describeGhostHabit(profile){
  const keys = Object.keys(profile.k);
  let sumMs = 0;
  let sumCount = 0;
  for(const key of keys){
    sumMs += profile.k[key].s;
    sumCount += profile.k[key].c;
  }
  const slow = keys
    .filter(key => profile.k[key].c >= 8)
    .sort((a, b) => profile.k[b].s / profile.k[b].c - profile.k[a].s / profile.k[a].c)
    .slice(0, 3);
  const weak = keys
    .filter(key => profile.k[key].n >= 8 && profile.k[key].m > 0)
    .sort((a, b) => profile.k[b].m / profile.k[b].n - profile.k[a].m / profile.k[a].n)
    .slice(0, 3);
  const pairs = Object.keys(profile.p).sort((a, b) => profile.p[b] - profile.p[a]).slice(0, 3);
  return {
    avgMs: sumCount > 0 ? Math.round(sumMs / sumCount) : 0,
    firstMs: profile.f.n > 0 ? Math.round(profile.f.s / profile.f.n) : 0,
    recoverMs: profile.r.n > 0 ? Math.round(profile.r.s / profile.r.n) : 0,
    slow,
    weak,
    pairs,
    samples: sumCount
  };
}

function ghostPublicEntry(entry){
  return {
    id: entry.id,
    name: entry.name,
    avatar: entry.avatar,
    title: entry.title,
    ts: entry.ts,
    score: entry.score,
    miss: entry.miss
  };
}

function foldGhostName(raw){
  return String(raw || "")
    .slice(0, 64)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function pickRandom(list){
  return list[Math.floor(Math.random() * list.length)];
}

export class GhostBank {
  constructor(state, env){
    this.state = state;
    this.env = env;
    this.recent = null;
    this.top = null;
    this.rate = new Map();
  }

  async load(){
    if(this.recent && this.top) return;
    const stored = await this.state.storage.get(["recent", "top"]);
    this.recent = stored.get("recent") || [];
    this.top = stored.get("top") || [];
  }

  json(data, status){
    return new Response(JSON.stringify(data), { status: status || 200, headers: corsHeaders() });
  }

  rateLimited(ip){
    const now = Date.now();
    for(const [key, entry] of this.rate){
      if(now - entry.firstAt > GHOST_RATE_WINDOW_MS) this.rate.delete(key);
    }
    const entry = this.rate.get(ip) || { count: 0, firstAt: now };
    entry.count += 1;
    this.rate.set(ip, entry);
    return entry.count > GHOST_RATE_MAX;
  }

  allEntries(){
    const seen = new Set();
    const out = [];
    for(const entry of this.top.concat(this.recent)){
      if(seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
    return out;
  }

  async submit(body){
    const w = sanitizeGhostTimes(body.w, GHOST_MAX_WORDS, GHOST_MIN_GAP_MS);
    const x = sanitizeGhostTimes(body.x, GHOST_MAX_MISSES, 0);
    if(!w || !x || w.length < GHOST_MIN_WORDS){
      return this.json({ error: "invalid_run" }, 400);
    }
    if(this.rateLimited(String(body.ip || "unknown"))){
      return this.json({ error: "rate_limited" }, 429);
    }
    const pk = String(body.pk || "");
    if(!pk) return this.json({ error: "invalid_player" }, 400);

    const ts = Date.now();
    const id = `${ts.toString(36)}${crypto.randomUUID().slice(0, 6)}`;
    const entry = {
      id,
      pk,
      name: sanitizeRankingName(body.name),
      avatar: sanitizeAvatar(body.avatar),
      title: sanitizeTitleId(body.title),
      ts,
      score: w.length,
      miss: x.length
    };

    await this.load();
    await this.state.storage.put(`r:${id}`, { w, x });

    this.recent.unshift(entry);
    const dropped = this.recent.splice(GHOST_RECENT_MAX);

    const previousTop = this.top.find(e => e.pk === pk);
    let topChanged = false;
    const beatsPrevious = !previousTop || entry.score > previousTop.score || (entry.score === previousTop.score && entry.miss < previousTop.miss);
    if(beatsPrevious){
      if(previousTop){
        this.top = this.top.filter(e => e.pk !== pk);
        dropped.push(previousTop);
      }
      let pos = 0;
      while(pos < this.top.length && (this.top[pos].score > entry.score || (this.top[pos].score === entry.score && this.top[pos].miss <= entry.miss))) pos++;
      if(pos < GHOST_TOP_MAX){
        this.top.splice(pos, 0, entry);
        topChanged = true;
        const overflow = this.top.splice(GHOST_TOP_MAX);
        for(const e of overflow) dropped.push(e);
      }
    }

    const keep = new Set(this.recent.concat(this.top).map(e => e.id));
    const stale = dropped.filter(e => !keep.has(e.id)).map(e => `r:${e.id}`);
    for(let i = 0; i < stale.length; i += 128){
      await this.state.storage.delete(stale.slice(i, i + 128));
    }

    await this.state.storage.put({ recent: this.recent, top: this.top });

    const profileKey = `p:${pk}`;
    const profile = (await this.state.storage.get(profileKey)) || emptyGhostProfile();
    mergeGhostProfile(profile, {
      k: sanitizeGhostKeys(body.keys),
      p: sanitizeGhostPairs(body.pairs),
      f: sanitizeGhostTiming(body.first, GHOST_INTERVAL_CAP_MS),
      r: sanitizeGhostTiming(body.recover, GHOST_RECOVER_CAP_MS)
    });
    profile.runs += 1;
    profile.best = Math.max(profile.best, entry.score);
    profile.name = entry.name;
    profile.updatedAt = ts;
    await this.state.storage.put(profileKey, profile);

    const rank = topChanged ? this.top.findIndex(e => e.id === id) + 1 : null;
    return this.json({ ok: true, id, rank: rank || null });
  }

  list(body){
    const query = foldGhostName(body.q).trim().slice(0, GHOST_QUERY_MAX);
    const minScore = clampInt(body.minScore, 0, 1000);
    const sort = body.sort === "new" ? "new" : "score";
    const filtered = query !== "" || minScore > 0 || sort === "new";
    const better = (a, b) => a.score > b.score || (a.score === b.score && a.miss < b.miss);
    const newer = (a, b) => a.ts > b.ts;
    const prefer = sort === "new" ? newer : better;
    const byPlayer = new Map();
    for(const entry of this.allEntries()){
      if(entry.score < GHOST_MIN_WORDS || entry.score < minScore) continue;
      if(query !== "" && !foldGhostName(entry.name).includes(query)) continue;
      const current = byPlayer.get(entry.pk);
      if(!current || prefer(entry, current)) byPlayer.set(entry.pk, entry);
    }
    const list = Array.from(byPlayer.values());
    if(sort === "new"){
      list.sort((a, b) => b.ts - a.ts);
    }else{
      list.sort((a, b) => b.score - a.score || a.miss - b.miss || b.ts - a.ts);
    }
    const size = filtered ? GHOST_SEARCH_SIZE : GHOST_LIST_SIZE;
    return this.json({
      top: list.slice(0, size).map(ghostPublicEntry),
      total: list.length
    });
  }

  chooseByTarget(candidates, target, strong){
    if(candidates.length === 0) return null;
    let goal = target;
    if(!(goal > 0)){
      const scores = candidates.map(e => e.score).sort((a, b) => a - b);
      goal = scores[Math.floor(scores.length / 2)];
    }
    if(strong){
      const above = candidates.filter(e => e.score >= goal + 2 && e.score <= Math.ceil(goal * 1.3) + 2);
      if(above.length > 0){
        above.sort((a, b) => a.score - b.score);
        return pickRandom(above.slice(0, 5));
      }
      const higher = candidates.filter(e => e.score > goal).sort((a, b) => a.score - b.score);
      if(higher.length > 0) return pickRandom(higher.slice(0, 3));
    }
    const sorted = candidates.slice().sort((a, b) => Math.abs(a.score - goal) - Math.abs(b.score - goal));
    return pickRandom(sorted.slice(0, 5));
  }

  async buildPick(entry, kind, withProfile){
    const body = await this.state.storage.get(`r:${entry.id}`);
    if(!body) return null;
    const profile = await this.state.storage.get(`p:${entry.pk}`);
    const out = {
      kind,
      ghost: { ...ghostPublicEntry(entry), w: body.w, x: body.x },
      habit: profile ? describeGhostHabit(profile) : null,
      profile: null
    };
    if(withProfile && profile && ghostProfileTotal(profile) >= GHOST_PROFILE_MIN_KEYS){
      out.profile = {
        k: profile.k,
        p: profile.p,
        f: profile.f,
        r: profile.r,
        runs: profile.runs,
        updatedAt: profile.updatedAt
      };
    }
    return out;
  }

  async pick(body){
    const kind = GHOST_KINDS.includes(body.kind) ? body.kind : "near";
    const own = String(body.pk || "");
    const target = clampInt(body.target, 0, 1000);
    const all = this.allEntries().filter(e => e.score >= GHOST_MIN_WORDS);
    const others = all.filter(e => !own || e.pk !== own);
    const pool = others.length > 0 ? others : all;

    if(kind === "id"){
      const entry = all.find(e => e.id === String(body.id || ""));
      if(!entry) return this.json({ ghost: null });
      return this.json(await this.buildPick(entry, kind, false) || { ghost: null });
    }

    if(kind === "top"){
      const topPool = this.top.filter(e => !own || e.pk !== own);
      const entry = topPool[0] || this.top[0];
      if(!entry) return this.json({ ghost: null });
      return this.json(await this.buildPick(entry, kind, false) || { ghost: null });
    }

    if(kind === "learned"){
      const tried = new Set();
      let fallback = null;
      for(let attempt = 0; attempt < 5; attempt++){
        const remaining = pool.filter(e => !tried.has(e.pk));
        const entry = this.chooseByTarget(remaining, target, false);
        if(!entry) break;
        tried.add(entry.pk);
        const result = await this.buildPick(entry, kind, true);
        if(!result) continue;
        if(result.profile) return this.json(result);
        if(!fallback) fallback = result;
      }
      return this.json(fallback || { ghost: null });
    }

    const entry = this.chooseByTarget(pool, target, kind === "strong");
    if(!entry) return this.json({ ghost: null });
    return this.json(await this.buildPick(entry, kind, false) || { ghost: null });
  }

  async purge(entries, extraKeys){
    const ids = new Set(entries.map(e => e.id));
    this.recent = this.recent.filter(e => !ids.has(e.id));
    this.top = this.top.filter(e => !ids.has(e.id));
    const keys = [...entries.map(e => `r:${e.id}`), ...extraKeys];
    for(let i = 0; i < keys.length; i += 128){
      await this.state.storage.delete(keys.slice(i, i + 128));
    }
    await this.state.storage.put({ recent: this.recent, top: this.top });
    return this.json({ removed: ids.size });
  }

  async removeByName(name){
    const target = foldGhostName(name).trim();
    if(!target) return this.json({ removed: 0 });
    const matches = e => foldGhostName(e.name).trim() === target;
    const entries = this.allEntries().filter(matches);
    const players = new Set(entries.map(e => `p:${e.pk}`));
    const profiles = await this.state.storage.list({ prefix: "p:" });
    const keys = [];
    for(const [key, profile] of profiles){
      if(matches(profile) || players.has(key)) keys.push(key);
    }
    return this.purge(entries, keys);
  }

  async renamePlayer(pk, name){
    let changed = false;
    for(const entry of this.allEntries()){
      if(entry.pk === pk && entry.name !== name){
        entry.name = name;
        changed = true;
      }
    }
    if(changed) await this.state.storage.put({ recent: this.recent, top: this.top });
    const profile = await this.state.storage.get(`p:${pk}`);
    if(profile && profile.name !== name){
      await this.state.storage.put(`p:${pk}`, { ...profile, name });
    }
    return this.json({ ok: true });
  }

  async removeById(id){
    const entry = this.allEntries().find(e => e.id === id);
    if(!entry) return this.json({ removed: 0 });
    const hasOther = this.allEntries().some(e => e.pk === entry.pk && e.id !== id);
    return this.purge([entry], hasOther ? [] : [`p:${entry.pk}`]);
  }

  adminList(){
    const entries = new Map(this.allEntries().map(e => [e.id, e]));
    const ghosts = [...entries.values()]
      .sort((a, b) => b.ts - a.ts)
      .map(e => ({ id: e.id, name: e.name, score: e.score, miss: e.miss, ts: e.ts }));
    return this.json({ ghosts });
  }

  async fetch(request){
    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    let body = {};
    try{
      body = await request.json();
    }catch(e){
      body = {};
    }
    await this.load();
    if(body.action === "removeByName") return this.removeByName(body.name);
    if(body.action === "rename") return this.renamePlayer(String(body.pk || ""), String(body.name || ""));
    if(body.action === "removeById") return this.removeById(String(body.id || ""));
    if(body.action === "adminList") return this.adminList();
    if(body.action === "submit") return this.submit(body);
    if(body.action === "list") return this.list(body);
    if(body.action === "pick") return this.pick(body);
    return this.json({ error: "unknown action" }, 400);
  }
}

async function handleGhost(request, env){
  if(request.method === "OPTIONS"){
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if(request.method !== "POST"){
    return new Response("method not allowed", { status: 405, headers: corsHeaders() });
  }
  if(!env.GHOST_BANK){
    return new Response(JSON.stringify({ error: "ghost_not_configured" }), { status: 503, headers: corsHeaders() });
  }
  let body;
  try{
    body = await request.json();
  }catch(e){
    return new Response(JSON.stringify({ error: "invalid body" }), { status: 400, headers: corsHeaders() });
  }
  if(!body || typeof body !== "object" || Array.isArray(body)){
    return new Response(JSON.stringify({ error: "invalid body" }), { status: 400, headers: corsHeaders() });
  }
  if(!isValidModeLevel(body.mode, body.level)){
    return new Response(JSON.stringify({ error: "invalid_mode" }), { status: 400, headers: corsHeaders() });
  }
  if(body.action !== "submit" && body.action !== "list" && body.action !== "pick"){
    return new Response(JSON.stringify({ error: "unknown action" }), { status: 400, headers: corsHeaders() });
  }

  const forward = { action: body.action };
  const session = body.token ? await resolveUserSession(env, body.token) : null;
  const guestId = typeof body.gid === "string" && /^[0-9a-f-]{16,40}$/i.test(body.gid) ? body.gid.toLowerCase() : "";

  if(body.action === "submit"){
    if(session){
      forward.pk = `u:${session.sub}`;
      forward.name = session.name;
    }else{
      const rejected = await rejectIfNameNotAllowed(env, body.name);
      if(rejected) return rejected;
      const guestName = sanitizeRankingName(body.name);
      forward.pk = guestId ? `g:${guestId}` : `g:${guestName}`;
      forward.name = guestName;
    }
    forward.avatar = body.avatar;
    forward.title = body.title;
    forward.w = body.w;
    forward.x = body.x;
    forward.keys = body.keys;
    forward.pairs = body.pairs;
    forward.first = body.first;
    forward.recover = body.recover;
    forward.ip = request.headers.get("CF-Connecting-IP") || "unknown";
  }else if(body.action === "list"){
    forward.q = body.q;
    forward.sort = body.sort;
    forward.minScore = body.minScore;
  }else if(body.action === "pick"){
    forward.pk = session ? `u:${session.sub}` : (guestId ? `g:${guestId}` : "");
    forward.kind = body.kind;
    forward.id = body.id;
    forward.target = body.target;
  }

  const stub = env.GHOST_BANK.get(env.GHOST_BANK.idFromName(`${body.mode}:${body.level}`));
  return stub.fetch(new Request("https://internal/ghost", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(forward)
  }));
}

const RANKING_EDGE_TTL_SECONDS = 10;

async function route(request, env){
    const url = new URL(request.url);

    if(url.pathname === "/admin"){
      return handleAdmin(request, env);
    }

    if(url.pathname === "/event-status"){
      if(request.method === "OPTIONS"){
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      const eventData = await getEventSettings(env);
      const enabled = Boolean(eventData.enabled) && String(eventData.month || "") === getCurrentMonthJST();
      return new Response(JSON.stringify({
        enabled,
        month: String(eventData.month || ""),
        combos: enabled && Array.isArray(eventData.combos) ? eventData.combos : [],
        notice: enabled ? String(eventData.notice || "") : ""
      }), { headers: corsHeaders() });
    }

    if(url.pathname === "/auth"){
      return handleAuth(request, env);
    }

    if(url.pathname === "/contact"){
      return handleContact(request, env);
    }

    if(url.pathname === "/playlog"){
      return handlePlayLog(request, env);
    }

    if(url.pathname === "/ghost"){
      return handleGhost(request, env);
    }

    if(url.pathname === "/presence"){
      if(!env.PRESENCE){
        return new Response("presence not configured", { status: 503 });
      }
      const presenceStub = env.PRESENCE.get(env.PRESENCE.idFromName("global"));
      return presenceStub.fetch(request);
    }

    if(url.pathname === "/admin-presence"){
      return handleAdminPresence(request, env);
    }

    if(url.pathname === "/ranking"){
      const mode = url.searchParams.get("mode") || "hiragana";
      const level = url.searchParams.get("level") || "beginner";
      const force = url.searchParams.get("force") || "";
      if(request.method === "OPTIONS"){
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if(!isValidModeLevel(mode, level)){
        return new Response(JSON.stringify({ error: "invalid_mode" }), { status: 400, headers: corsHeaders() });
      }
      const id = env.RANKING.idFromName(`${mode}:${level}`);
      const stub = env.RANKING.get(id);

      const eventData = await getEventSettings(env);
      const eventEnabled = Boolean(eventData.enabled);
      const eventMonth = String(eventData.month || "");
      const eventCombos = Array.isArray(eventData.combos) ? eventData.combos : [];
      const eventActive = eventEnabled && eventMonth === getCurrentMonthJST() && eventCombos.includes(`${mode}:${level}`);

      if(request.method === "GET"){
        if(force === "event"){
          if(!EVENT_RESULT_COMBOS.includes(`${mode}:${level}`)){
            return new Response(JSON.stringify({ error: "no_event" }), { status: 404, headers: corsHeaders() });
          }
          const res = await stub.fetch(new Request("https://internal/ranking", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "getMonthRanking", month: EVENT_RESULT_MONTH })
          }));
          const data = await res.json();
          return new Response(JSON.stringify({ scores: data.top20 || [], eventMode: true, month: EVENT_RESULT_MONTH }), { headers: corsHeaders() });
        }
        if(force === "normal"){
          const res = await stub.fetch(request);
          const scores = await res.json();
          return new Response(JSON.stringify({ scores, eventMode: false, month: "" }), { headers: corsHeaders() });
        }
        if(eventActive){
          const res = await stub.fetch(new Request("https://internal/ranking", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "getMonthRanking", month: eventMonth })
          }));
          const data = await res.json();
          return new Response(JSON.stringify({ scores: data.top20 || [], eventMode: true, month: eventMonth }), { headers: corsHeaders() });
        }
        const res = await stub.fetch(request);
        const scores = await res.json();
        return new Response(JSON.stringify({ scores, eventMode: false, month: "" }), { headers: corsHeaders() });
      }

      if(request.method === "POST"){
        let body;
        try{
          body = await request.json();
        }catch(e){
          return new Response(JSON.stringify({ error: "invalid body" }), { status: 400, headers: corsHeaders() });
        }
        if(!body || typeof body !== "object" || Array.isArray(body) || body.action !== undefined){
          return new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: corsHeaders() });
        }
        const forwardBody = {
          score: body.score,
          name: body.name,
          token: body.token,
          gid: body.gid
        };
        if(force === "event"){
          return new Response(JSON.stringify({ error: "no_event" }), { status: 409, headers: corsHeaders() });
        } else if(force === "normal"){
          forwardBody.__forceNormal = true;
        }
        return stub.fetch(new Request(`https://internal/ranking?mode=${mode}&level=${level}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(forwardBody)
        }));
      }

      return new Response("method not allowed", { status: 405, headers: corsHeaders() });
    }

    if(url.pathname === "/lobby"){
      const mode = url.searchParams.get("mode") || "hiragana";
      const level = url.searchParams.get("level") || "beginner";
      if(!isValidModeLevel(mode, level)){
        return new Response("bad request", { status: 400 });
      }
      const id = env.LOBBY.idFromName("all");
      const stub = env.LOBBY.get(id);
      return stub.fetch(request);
    }

    if(url.pathname === "/friend-nearby"){
      if(request.method === "OPTIONS"){
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if(request.method !== "GET"){
        return new Response("method not allowed", { status: 405, headers: corsHeaders() });
      }
      const noStore = { ...corsHeaders(), "Cache-Control": "no-store" };
      const ipHash = await hashNetworkKey(networkKeyFromRequest(request));
      if(!ipHash || !env.FRIEND_REGISTRY){
        return new Response(JSON.stringify({ rooms: [] }), { headers: noStore });
      }
      const regId = env.FRIEND_REGISTRY.idFromName("global");
      const regStub = env.FRIEND_REGISTRY.get(regId);
      const res = await regStub.fetch(new Request("https://internal/registry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "nearby", ipHash })
      }));
      let rooms = [];
      try{
        rooms = (await res.json()).rooms || [];
      }catch(e){
        rooms = [];
      }
      const checked = await Promise.all(rooms.map(async (room) => {
        try{
          const roomStub = env.FRIEND_ROOM.get(env.FRIEND_ROOM.idFromName(room.code));
          const statusRes = await roomStub.fetch(new Request("https://internal/friend-room", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "status" })
          }));
          const status = await statusRes.json();
          if(status.alive === false){
            await regStub.fetch(new Request("https://internal/registry", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "unregister", code: room.code })
            }));
            return null;
          }
        }catch(e){}
        return room;
      }));
      return new Response(JSON.stringify({ rooms: checked.filter(Boolean) }), { headers: noStore });
    }

    if(url.pathname.startsWith("/friend/")){
      const code = url.pathname.split("/")[2];
      if(!code){
        return new Response("missing room code", { status: 400 });
      }
      if(!/^[0-9]{6}$/.test(code)){
        return new Response("invalid room code", { status: 400 });
      }
      const id = env.FRIEND_ROOM.idFromName(code);
      const stub = env.FRIEND_ROOM.get(id);
      return stub.fetch(request);
    }

    if(url.pathname.startsWith("/match/")){
      const matchId = url.pathname.split("/")[2];
      if(!matchId || !UUID_RE.test(matchId)){
        return new Response("invalid match id", { status: 400 });
      }
      const id = env.MATCH.idFromName(matchId);
      const stub = env.MATCH.get(id);
      return stub.fetch(request);
    }

    return new Response("not found", { status: 404 });
}

export default {
  async fetch(request, env, ctx){
    const url = new URL(request.url);
    if(request.method === "GET" && url.pathname === "/ranking"){
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const hit = await cache.match(cacheKey);
      if(hit) return hit;
      const res = await route(request, env);
      if(res.status === 200){
        const headers = new Headers(res.headers);
        headers.set("Cache-Control", `public, max-age=0, s-maxage=${RANKING_EDGE_TTL_SECONDS}`);
        const cached = new Response(await res.text(), { status: 200, headers });
        ctx.waitUntil(cache.put(cacheKey, cached.clone()));
        return cached;
      }
      return res;
    }
    if(request.method === "GET" && url.pathname === "/event-status"){
      const res = await route(request, env);
      if(res.status === 200){
        const headers = new Headers(res.headers);
        headers.set("Cache-Control", "public, max-age=15");
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }
    return route(request, env);
  }
};
