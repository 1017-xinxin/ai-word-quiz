// AI 出题：大模型结构化提示词批量生成四级题，程序校验后入题库。
// 国产大模型（OpenAI 兼容接口）：.env 里填 AI_API_KEY，默认智谱 GLM-4.7-Flash（免费）。
// 也可换通义/Kimi：改 AI_BASE_URL 和 AI_MODEL 即可，Key 只存本机 .env，不要发到聊天里。
// 生成结果缓存到 ai-questions.json，校验不合格的题目丢弃并记录数量。
const fs = require("fs");
const path = require("path");

const CACHE = path.join(__dirname, "ai-questions.json");
const BASE_URL = process.env.AI_BASE_URL || "https://open.bigmodel.cn/api/paas/v4";
const MODEL = process.env.AI_MODEL || "glm-4.7-flash"; // 智谱当前免费文本模型（旧 glm-4-flash 已不在现行定价表）

function buildPrompt(letter, exclude) {
  return `你是大学英语四级出题老师。生成 30 道以字母 ${letter} 开头的四级词汇四选一题，只输出 JSON 数组，不要任何解释文字。
不要出这些已经有的词：${exclude.join(", ")}
每道题格式：{"word":"英文单词或词组","pos":"词性如 adj./v./n.","phonetic":"英式音标如 /tʌf/","level":"四级","options":["中文释义1","中文释义2","中文释义3","中文释义4"],"answer":正确选项下标0到3}
要求：
1. 单词必须是四级大纲词汇，不要六级/考研超纲词。
2. 干扰项要 plausible：优先选形近词、义近词的释义，不要一眼能排除。
3. 四个选项互不重复，只有一个正确答案。
4. answer 下标随机分布，不要全是同一个。`;
}

function validate(q) {
  if (!q || typeof q.word !== "string" || !q.word.trim()) return false;
  if (!Array.isArray(q.options) || q.options.length !== 4) return false;
  if (q.options.some(o => typeof o !== "string" || !o.trim())) return false;
  if (new Set(q.options.map(o => o.trim())).size !== 4) return false;
  if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) return false;
  return true;
}

// 模型不一定乖乖只输出数组：容错代码块标记、前后解释文字、{"questions":[...]} 包裹。
function parseQuestions(text) {
  const cleaned = String(text || "").replace(/```json|```/g, "").trim();
  let raw;
  try { raw = JSON.parse(cleaned); }
  catch {
    const start = cleaned.indexOf("[");
    const end = cleaned.lastIndexOf("]");
    if (start < 0 || end <= start) throw new Error("模型输出里找不到 JSON 数组");
    raw = JSON.parse(cleaned.slice(start, end + 1));
  }
  if (!Array.isArray(raw)) raw = raw.questions || raw.data || [];
  if (!Array.isArray(raw)) throw new Error("模型输出不是题目数组");
  const seen = new Set();
  const valid = [];
  for (const q of raw) {
    if (!validate(q)) continue;
    const key = q.word.trim().toLowerCase();
    if (seen.has(key)) continue; // 同一批次内重复词只留一道
    seen.add(key);
    valid.push({ ...q, word: q.word.trim(), options: q.options.map(o => o.trim()), level: "四级" });
  }
  return { total: raw.length, valid };
}

async function generateBatch(apiKey, letter, exclude) {
  console.log(`AI 出题：正在调用 ${MODEL} 生成 30 道 ${letter} 开头的题，最多等 120 秒……`);
  let resp;
  try {
    resp = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: buildPrompt(letter, exclude) }],
        temperature: 0.8,
      }),
      signal: AbortSignal.timeout(120000), // 后台生成，给足 120 秒
    });
  } catch (e) {
    if (e.name === "TimeoutError" || e.name === "AbortError") throw new Error("AI 接口 120 秒未响应");
    throw e;
  }
  if (!resp.ok) throw new Error(`AI API ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content || "[]";
  const { total, valid } = parseQuestions(text);
  console.log(`AI 出题：生成 ${total} 道，校验通过 ${valid.length} 道，丢弃 ${total - valid.length} 道`);
  return valid;
}

async function loadQuestions(localBank) {
  let cached = [];
  if (fs.existsSync(CACHE)) {
    try { cached = JSON.parse(fs.readFileSync(CACHE, "utf8")).filter(validate); } catch {}
  }
  const apiKey = process.env.AI_API_KEY;
  if (apiKey) {
    try {
      // 每启动跑 2 批、按字母轮换并把已有词告诉模型避开，减少重复、涨得更快
      const seen = new Set([...localBank, ...cached].map(q => q.word.toLowerCase()));
      const letters = "abcdefghijklmnopqrstuvwxyz".split("").sort(() => Math.random() - 0.5).slice(0, 2);
      let addedTotal = 0;
      for (const letter of letters) {
        try {
          const exclude = [...seen].filter(w => w.startsWith(letter)).slice(0, 30);
          const fresh = await generateBatch(apiKey, letter, exclude);
          const added = fresh.filter(q => !seen.has(q.word.toLowerCase()));
          added.forEach(q => seen.add(q.word.toLowerCase()));
          cached = [...cached, ...added];
          addedTotal += added.length;
          fs.writeFileSync(CACHE, JSON.stringify(cached, null, 2));
        } catch (e) {
          console.log(`AI 出题 ${letter} 批失败，跳过：`, e.message.slice(0, 120));
          if (String(e.message).includes("429")) await new Promise(r => setTimeout(r, 10000)); // 限流就等 10 秒再下一批
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      console.log(`AI 题库缓存：本次新增 ${addedTotal} 道，累计 ${cached.length} 道`);
    } catch (e) {
      console.log("AI 出题失败，使用本地题库：", e.message.slice(0, 200));
    }
  } else {
    console.log("未设置 AI_API_KEY，使用本地题库（设置后自动 AI 扩题）");
  }
  return [...localBank, ...cached];
}

module.exports = { loadQuestions, validate, parseQuestions };
