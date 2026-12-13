// AI 单词竞答 · 直播间模式
// 服务端持续循环出题，打开页面输昵称即加入，刷到就能答当前题。
// 计分（对齐录屏规则）：首位答对 +20，第 2-5 位答对 +10，其余答对/答错/超时 0 分。服务端权威判分，每人每题一次。
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
let questions = require("./questions");
// 先读 .env 再加载 AI 模块，这样 AI_MODEL / AI_BASE_URL 的自定义值也能生效；
// 容错 Windows 记事本的 BOM、CRLF、等号两侧空格和引号。
try {
  fs.readFileSync(path.join(__dirname, ".env"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  });
} catch {}
const { loadQuestions } = require("./ai-questions");

const PORT = process.env.PORT || 3000;
const QUESTION_MS = 15000; // 每题 15 秒（对齐直播间）
const REVEAL_MS = 3000;    // 公布答案 3 秒

const players = new Map();
const byName = new Map(); // 名字索引，加入 O(1) 查找 // id -> {id, name, score, correct, total, streak}
let nextId = 1;
// SQLite 持久化：积分落盘，服务器重启不丢（Node 内置 node:sqlite，无需装包）
let db = null;
try {
  const { DatabaseSync } = require("node:sqlite");
  db = new DatabaseSync(path.join(__dirname, "quiz.db"));
  db.exec("CREATE TABLE IF NOT EXISTS players (name TEXT PRIMARY KEY, score INTEGER, correct INTEGER, total INTEGER, streak INTEGER, updated TEXT)");
  for (const row of db.prepare("SELECT * FROM players").all()) {
    const id = nextId++;
    const p = { id, name: row.name, score: row.score, correct: row.correct, total: row.total, streak: row.streak }; players.set(id, p); byName.set(row.name, p);
  }
  console.log(`SQLite 已接入：恢复 ${players.size} 位玩家积分`);
} catch (e) { console.log("SQLite 不可用，积分仅存内存：", e.message); }
function savePlayer(p) {
  if (!db) return;
  db.prepare("INSERT INTO players VALUES (?,?,?,?,?,datetime('now','localtime')) ON CONFLICT(name) DO UPDATE SET score=excluded.score, correct=excluded.correct, total=excluded.total, streak=excluded.streak, updated=excluded.updated")
    .run(p.name, p.score, p.correct, p.total, p.streak);
}
let qIndex = -1;
let phase = "question"; // question | reveal
let phaseEndsAt = Date.now();
let answered = new Map(); // playerId -> {choice, correct, points}
let firstCorrectId = null;
let correctCount = 0;
let optionCounts = [0, 0, 0, 0];

function shuffle(a) { const x = [...a]; for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; } return x; }
let order = shuffle(questions.map((_, i) => i));

function currentQuestion() { return questions[order[qIndex % order.length]]; }

let boardCache = null;
function leaderboard() {
  if (!boardCache) boardCache = [...players.values()]
    .sort((a, b) => b.score - a.score).slice(0, 20)
    .map(p => ({ name: p.name, score: p.score, correct: p.correct, total: p.total }));
  return boardCache;
}

function stateFor(playerId) {
  const q = currentQuestion();
  const mine = answered.get(playerId);
  return {
    type: "state",
    phase,
    endsAt: phaseEndsAt,
    serverNow: Date.now(),
    question: { word: q.word, pos: q.pos, phonetic: q.phonetic, level: q.level, options: q.options },
    answer: phase === "reveal" ? q.answer : null,
    answeredCount: answered.size,
    optionCounts,
    questionNo: qIndex + 1,
    questionTotal: order.length,
    firstCorrectName: firstCorrectId ? (players.get(firstCorrectId) || {}).name : null,
    correctTotal: correctCount,
    playerCount: players.size,
    myResult: mine ? { choice: mine.choice, correct: mine.correct, points: mine.points, streak: mine.streak, streakBonus: mine.streakBonus } : null,
    leaderboard: leaderboard(),
  };
}

const clients = new Map(); // ws -> playerId
let broadcastTimer = null;
function broadcast(immediate) {
  const send = () => { broadcastTimer = null;
    for (const [ws, pid] of clients) if (ws.readyState === 1) ws.send(JSON.stringify(stateFor(pid)));
  };
  if (immediate) { if (broadcastTimer) clearTimeout(broadcastTimer); send(); }
  else if (!broadcastTimer) broadcastTimer = setTimeout(send, 300); // 批量合并，千人同时答题也不刷爆
}

function nextPhase() {
  if (phase === "question") {
    phase = "reveal";
    phaseEndsAt = Date.now() + REVEAL_MS;
  } else {
    qIndex++;
    if (qIndex % order.length === 0 && qIndex > 0) order = shuffle(order);
    phase = "question";
    phaseEndsAt = Date.now() + QUESTION_MS;
    answered = new Map();
    firstCorrectId = null;
    correctCount = 0;
    optionCounts = [0, 0, 0, 0];
  }
  broadcast(true);
  setTimeout(nextPhase, phaseEndsAt - Date.now());
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/player")) {
    const name = new URL(req.url, "http://x").searchParams.get("name") || "";
    // 名字查询查全部玩家（排行榜推送只带前 20 名，查询不能只查前 20）
    const all = [...players.values()].sort((a, b) => b.score - a.score);
    const idx = all.findIndex(p => p.name === name);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(idx >= 0
      ? { found: true, name, rank: idx + 1, score: all[idx].score, correct: all[idx].correct, total: all[idx].total, players: all.length }
      : { found: false, name }));
  }
  const file = req.url === "/" ? "index.html" : req.url.slice(1);
  const fp = path.join(__dirname, "public", file);
  if (!fp.startsWith(path.join(__dirname, "public")) || !fs.existsSync(fp)) {
    res.writeHead(404); return res.end("not found");
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  fs.createReadStream(fp).pipe(res);
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  let pid = null;
  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === "join" && !pid) {
      const name = String(msg.name || "游客").slice(0, 12) || "游客";
      const existing = byName.get(name);
      if (existing) { pid = existing.id; }
      else { pid = nextId++; const np = { id: pid, name, score: 0, correct: 0, total: 0, streak: 0 }; players.set(pid, np); byName.set(name, np); }
      clients.set(ws, pid);
      ws.send(JSON.stringify({ type: "joined", playerId: pid, name }));
      ws.send(JSON.stringify(stateFor(pid))); // 只给新人发状态，不惊动全场（大并发关键）
    } else if (msg.type === "answer" && pid) {
      if (phase !== "question" || answered.has(pid)) return;
      const q = currentQuestion();
      const correct = msg.choice === q.answer;
      const p = players.get(pid);
      let points = 0, streakBonus = 0;
      if (correct) {
        p.streak++;
        correctCount++;
        points = correctCount === 1 ? 20 : correctCount <= 5 ? 10 : 0;
        if (firstCorrectId === null) firstCorrectId = pid;
      } else { points = 0; p.streak = 0; }
      p.score += points;
      p.total++; if (correct) p.correct++; savePlayer(p);
      answered.set(pid, { choice: msg.choice, correct, points, streak: p.streak, streakBonus });
      optionCounts[msg.choice]++; boardCache = null;
      broadcast();
    }
  });
  ws.on("close", () => { clients.delete(ws); });
});

// 先用本地+缓存题库立刻启动，AI 扩题在后台跑，不让玩家等生成
const fs2 = require("fs");
try {
  const cached = JSON.parse(fs2.readFileSync(path.join(__dirname, "ai-questions.json"), "utf8"));
  if (Array.isArray(cached) && cached.length) questions = [...questions, ...cached];
} catch {}
order = shuffle(questions.map((_, i) => i));
console.log(`题库就绪：共 ${questions.length} 道四级题`);
qIndex = 0;
phaseEndsAt = Date.now() + QUESTION_MS;
setTimeout(nextPhase, QUESTION_MS);
server.listen(PORT, () => console.log(`AI 单词竞答已启动: http://localhost:${PORT}`));
loadQuestions(questions).then(all => {
  if (all.length > questions.length) {
    questions = all;
    order = shuffle(questions.map((_, i) => i));
    console.log(`AI 扩题完成：题库更新为 ${questions.length} 道`);
  }
});
