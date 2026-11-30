import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import multer from "multer";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import db from "./db.js";
import { parseQuestions, translateQuestions, explainQuestion } from "./ai.js";

const app = express();
const PORT = Number(process.env.PORT || 8787);
const allowedOrigins = (process.env.ALLOW_ORIGIN || "http://localhost:5173,http://127.0.0.1:5173")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({
  origin(origin, cb) {
    if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes("*")) return cb(null, true);
    return cb(new Error("CORS द्वारे अनुमती नाकारली गेली."));
  }
}));
app.use(express.json({ limit: "12mb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 120 }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 12 }
});

const nowISO = () => new Date().toISOString();
const safeJSON = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

function fisherYatesShuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

app.get("/api/health", (req, res) => res.json({
  ok: true,
  aiEnabled: Boolean(process.env.OPENAI_API_KEY),
  researchEnabled: Boolean(process.env.TAVILY_API_KEY)
}));

app.post("/api/extract", upload.array("files", 12), async (req, res) => {
  try {
    const text = String(req.body.text || "");
    const language = String(req.body.language || "auto");
    if (!text.trim()) return res.status(400).json({ error: "अपलोडमधून मजकूर मिळाला नाही." });
    const questions = await parseQuestions(text, language);
    res.json({
      questions,
      count: questions.length,
      usedAI: Boolean(process.env.OPENAI_API_KEY),
      message: questions.length ? "" : "MCQ आढळले नाहीत. प्रश्न-पर्याय स्पष्ट असलेला मजकूर तपासा."
    });
  } catch (e) {
    res.status(500).json({ error: e.message || "प्रश्न काढताना त्रुटी." });
  }
});

app.post("/api/translate", async (req, res) => {
  try {
    const questions = await translateQuestions(req.body.questions || [], req.body.language || "Marathi");
    res.json({ questions });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/explain", async (req, res) => {
  try {
    const result = await explainQuestion(req.body.question, req.body.language || "Marathi");
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/tests", (req, res) => {
  try {
    const id = crypto.randomUUID();
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (!questions.length) return res.status(400).json({ error: "प्रश्न उपलब्ध नाहीत." });
    const settings = req.body.settings || {};
    const title = String(req.body.title || "माझी CBT टेस्ट").slice(0, 120);
    db.prepare("INSERT INTO tests (id,title,language,questions_json,settings_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(id, title, settings.language || "mr", JSON.stringify(questions), JSON.stringify(settings), nowISO());
    res.json({ id, title });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/tests", (req, res) => {
  const rows = db.prepare("SELECT id,title,language,created_at FROM tests ORDER BY created_at DESC LIMIT 100").all();
  res.json(rows);
});

app.get("/api/tests/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM tests WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "टेस्ट सापडली नाही." });
  res.json({ ...row, questions: safeJSON(row.questions_json, []), settings: safeJSON(row.settings_json, {}) });
});

app.post("/api/sessions", (req, res) => {
  const test = db.prepare("SELECT * FROM tests WHERE id=?").get(req.body.testId);
  if (!test) return res.status(404).json({ error: "टेस्ट सापडली नाही." });
  const questions = safeJSON(test.questions_json, []);
  const settings = safeJSON(test.settings_json, {});
  const count = questions.length;
  const durationMs = Math.max(20 * 60_000, Number(settings.durationMinutes || count) * 60_000);
  const id = crypto.randomUUID();
  const started = Date.now();
  const shuffle = Boolean(settings.shuffleQuestions);
  const ordered = shuffle ? fisherYatesShuffle(questions) : questions;
  db.prepare("INSERT INTO sessions (id,test_id,status,answers_json,marked_json,started_at,deadline_at,remaining_ms,paused) VALUES (?,?,?,?,?,?,?,?,0)")
    .run(id, test.id, "active", JSON.stringify({ _order: ordered.map(q => q.id) }), "[]", started, started + durationMs, durationMs);
  res.json({ sessionId: id, durationMs, deadlineAt: started + durationMs });
});

function getSession(id) {
  const s = db.prepare("SELECT * FROM sessions WHERE id=?").get(id);
  if (!s) return null;
  const t = db.prepare("SELECT * FROM tests WHERE id=?").get(s.test_id);
  if (!t) return null;
  const questions = safeJSON(t.questions_json, []);
  const state = safeJSON(s.answers_json, {});
  const order = state._order || questions.map(q => q.id);
  const orderedQuestions = order.map(qid => questions.find(q => q.id === qid)).filter(Boolean);
  return {
    s,
    t,
    questions: orderedQuestions,
    answers: Object.fromEntries(Object.entries(state).filter(([k]) => k !== "_order")),
    marked: safeJSON(s.marked_json, [])
  };
}

app.get("/api/sessions/:id", (req, res) => {
  const data = getSession(req.params.id);
  if (!data) return res.status(404).json({ error: "सेशन सापडले नाही." });
  const remaining = data.s.paused ? data.s.remaining_ms : Math.max(0, data.s.deadline_at - Date.now());
  res.json({
    sessionId: data.s.id,
    testId: data.t.id,
    title: data.t.title,
    status: data.s.status,
    paused: Boolean(data.s.paused),
    remainingMs: remaining,
    questions: data.questions.map(({ id, question, options, needsReview }) => ({ id, question, options, needsReview })),
    answers: data.answers,
    marked: data.marked
  });
});

app.patch("/api/sessions/:id", (req, res) => {
  const data = getSession(req.params.id);
  if (!data) return res.status(404).json({ error: "सेशन सापडले नाही." });
  if (data.s.status !== "active") return res.status(409).json({ error: "हा सेशन सक्रिय नाही." });
  const answers = req.body.answers || data.answers;
  const marked = req.body.marked || data.marked;
  const remaining = data.s.paused ? data.s.remaining_ms : Math.max(0, data.s.deadline_at - Date.now());
  let paused = data.s.paused;
  if (req.body.action === "pause" && !paused) {
    paused = 1;
  } else if (req.body.action === "resume" && paused) {
    paused = 0;
  }
  const deadline = paused ? data.s.deadline_at : Date.now() + remaining;
  const stored = { ...answers, _order: safeJSON(data.s.answers_json, {})._order };
  db.prepare("UPDATE sessions SET answers_json=?,marked_json=?,remaining_ms=?,paused=?,deadline_at=? WHERE id=?")
    .run(JSON.stringify(stored), JSON.stringify(marked), remaining, paused ? 1 : 0, deadline, req.params.id);
  res.json({ ok: true, paused: Boolean(paused), remainingMs: remaining });
});

app.post("/api/sessions/:id/submit", (req, res) => {
  const data = getSession(req.params.id);
  if (!data) return res.status(404).json({ error: "सेशन सापडले नाही." });
  if (data.s.status === "submitted") return res.json(safeJSON(data.s.result_json, {}));
  const settings = safeJSON(data.t.settings_json, {});
  const total = data.questions.length;
  let correct = 0, wrong = 0, skipped = 0, score = 0;
  const details = data.questions.map(q => {
    const selected = data.answers[q.id];
    const isSkipped = selected === undefined || selected === null || selected === "";
    const isCorrect = !isSkipped && q.answerIndex !== null && Number(selected) === Number(q.answerIndex);
    if (isSkipped) skipped++;
    else if (isCorrect) correct++;
    else wrong++;
    if (isCorrect) score += Number(settings.marksPerQuestion ?? 1);
    else if (!isSkipped) score -= Number(settings.negativeMarks || 0);
    return {
      id: q.id,
      question: q.question,
      options: q.options,
      selected: isSkipped ? null : Number(selected),
      answerIndex: q.answerIndex,
      explanation: q.explanation || "",
      needsReview: q.needsReview
    };
  });
  const result = {
    total,
    correct,
    wrong,
    skipped,
    score: Math.round(score * 100) / 100,
    maxScore: total * Number(settings.marksPerQuestion ?? 1),
    autoSubmitted: Boolean(req.body?.autoSubmitted),
    details
  };
  db.prepare("UPDATE sessions SET status='submitted',submitted_at=?,result_json=?,paused=0 WHERE id=?")
    .run(nowISO(), JSON.stringify(result), req.params.id);
  db.prepare("INSERT INTO results (id,test_id,title,score,correct,wrong,skipped,total,result_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(crypto.randomUUID(), data.t.id, data.t.title, result.score, correct, wrong, skipped, total, JSON.stringify(result), nowISO());
  res.json(result);
});

app.get("/api/results", (req, res) => {
  res.json(db.prepare("SELECT id,test_id,title,score,correct,wrong,skipped,total,created_at FROM results ORDER BY created_at DESC LIMIT 100").all());
});

app.get("/api/results/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM results WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "निकाल सापडला नाही." });
  res.json({ ...row, result: safeJSON(row.result_json, {}) });
});

app.delete("/api/tests/:id", (req, res) => {
  db.prepare("DELETE FROM tests WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

const clientDist = path.resolve("dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get("*", (req, res) => res.sendFile(path.join(clientDist, "index.html")));
}

app.listen(PORT, () => console.log(`Smart CBT server running on http://localhost:${PORT}`));
