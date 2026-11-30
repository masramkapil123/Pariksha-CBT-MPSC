import crypto from "node:crypto";
import OpenAI from "openai";
import { tavily } from "@tavily/core";

const client = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

function extractJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("AI ने वैध प्रश्न-सूची दिली नाही.");
  return JSON.parse(cleaned.slice(start, end + 1));
}

export async function parseQuestions(text, language = "auto") {
  if (!client) return parseQuestionsFallback(text);
  const prompt = `Extract every multiple-choice question from the supplied material.
Return ONLY a JSON array. Each item: {"question":"...","options":["A","B","C","D"],"answerIndex":0,"explanation":"","sourceText":"","needsReview":false}.
Use answerIndex null if answer is not explicitly known. Never invent an answer. Preserve the source language (${language}).
If a question has fewer than four options, retain available options and fill missing ones as "पर्याय उपलब्ध नाही"; set needsReview true.
If the material has no MCQs, return [].
MATERIAL:
${text.slice(0, 90000)}`;
  const response = await client.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: 0.1,
    messages: [{ role: "user", content: prompt }]
  });
  const arr = extractJson(response.choices[0].message.content || "[]");
  return arr.map(normalizeQuestion).filter(q => q.question);
}

function labelToIndex(lbl) {
  const clean = String(lbl || "").trim().toUpperCase();
  if (clean === "A" || clean === "1" || clean === "अ" || clean === "क") return 0;
  if (clean === "B" || clean === "2" || clean === "ब" || clean === "ख") return 1;
  if (clean === "C" || clean === "3" || clean === "क" || clean === "ग") return 2;
  if (clean === "D" || clean === "4" || clean === "ड" || clean === "घ") return 3;
  return null;
}

export function parseQuestionsFallback(text) {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const out = [];
  let current = null;

  const optRegex = /^(?:\(?([A-Da-d1-4अआइईउऊएऐओऔकखगघबड])\s*[.)\]:-])\s*(.+)$/;
  const qStartRegex = /^(?:प्रश्न\s*)?(?:Q(?:uestion)?\.?\s*)?(\d{1,3})\s*[.)、:-]\s*(.+)$/i;
  const ansRegex = /^(?:उत्तर|बरोबर उत्तर|Ans(?:wer)?|Key)\s*[:\-–]\s*\(?([A-Da-d1-4अआइईउऊएऐओऔकखगघबड])\)?/i;
  const expRegex = /^(?:स्पष्टीकरण|विश्लेषण|Explanation)\s*[:\-–]\s*(.+)$/i;

  for (const line of lines) {
    const ansMatch = line.match(ansRegex);
    if (ansMatch && current) {
      const idx = labelToIndex(ansMatch[1]);
      if (idx !== null) {
        current.answerIndex = idx;
        current.needsReview = false;
      }
      continue;
    }

    const expMatch = line.match(expRegex);
    if (expMatch && current) {
      current.explanation = (current.explanation ? current.explanation + " " : "") + expMatch[1].trim();
      continue;
    }

    const optMatch = line.match(optRegex);
    if (optMatch && current && current.options.length < 4) {
      current.options.push(optMatch[2].trim());
      continue;
    }

    const qMatch = line.match(qStartRegex);
    if (qMatch) {
      if (current) out.push(normalizeQuestion(current));
      current = {
        question: qMatch[2].trim(),
        options: [],
        answerIndex: null,
        explanation: "",
        needsReview: true
      };
      continue;
    }

    if (current) {
      if (current.options.length === 0) {
        current.question += " " + line;
      } else if (current.explanation) {
        current.explanation += " " + line;
      } else {
        const lastIdx = current.options.length - 1;
        current.options[lastIdx] += " " + line;
      }
    }
  }
  if (current) out.push(normalizeQuestion(current));
  return out.filter(q => q.question);
}

function normalizeQuestion(q) {
  const options = Array.isArray(q.options) ? q.options.slice(0, 4) : [];
  while (options.length < 4) options.push("पर्याय उपलब्ध नाही");
  const answer = Number.isInteger(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex < 4 ? q.answerIndex : null;
  return {
    id: q.id || crypto.randomUUID(),
    question: String(q.question || "").trim(),
    options: options.map(x => String(x ?? "")),
    answerIndex: answer,
    explanation: String(q.explanation || ""),
    sourceText: String(q.sourceText || ""),
    needsReview: Boolean(q.needsReview || answer === null || options.includes("पर्याय उपलब्ध नाही"))
  };
}

export async function translateQuestions(questions, targetLanguage) {
  if (!client) throw new Error("भाषांतरासाठी .env मध्ये OPENAI_API_KEY आवश्यक आहे.");
  const response = await client.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [{
      role: "user",
      content: `Translate question, all options and explanation into ${targetLanguage}. Keep IDs and answerIndex unchanged. Return {"questions":[...]}. Data: ${JSON.stringify(questions).slice(0, 70000)}`
    }]
  });
  const data = JSON.parse(response.choices[0].message.content || "{}");
  return (data.questions || []).map(normalizeQuestion);
}

export async function explainQuestion(question, language = "Marathi") {
  if (!client) throw new Error("AI स्पष्टीकरणासाठी .env मध्ये OPENAI_API_KEY आवश्यक आहे.");
  let research = "";
  if (process.env.TAVILY_API_KEY) {
    try {
      const tv = tavily({ apiKey: process.env.TAVILY_API_KEY });
      const res = await tv.search({ query: question.question, searchDepth: "basic", maxResults: 4 });
      research = (res.results || []).map(x => `${x.title}\n${x.url}\n${x.content}`).join("\n\n").slice(0, 10000);
    } catch {}
  }
  const response = await client.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [{
      role: "user",
      content: `Answer in ${language}. Explain the correct answer and EACH of the four options. If the answer key is uncertain, clearly say so; do not pretend certainty. Distinguish misleading/distractor options. Cite URLs only from research snippets provided. Return JSON {"answerIndex":0 or null,"summary":"","options":[{"index":0,"verdict":"योग्य/अयोग्य/अपुरा संदर्भ","explanation":""}],"sources":[{"title":"","url":""}],"confidence":"high/medium/low"}. QUESTION: ${JSON.stringify(question)}. RESEARCH: ${research}`
    }]
  });
  return JSON.parse(response.choices[0].message.content || "{}");
}
