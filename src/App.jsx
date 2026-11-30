import React, { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import mammoth from "mammoth/mammoth.browser";
import { createWorker } from "tesseract.js";
import "./style.css";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const api = async (url, options = {}) => {
  const r = await fetch(url, {
    headers: {
      ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {})
    },
    ...options
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "काहीतरी चूक झाली.");
  return data;
};

const formatTime = ms => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(sec / 3600)).padStart(2, "0")}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
};

async function extractFile(file, languages, onProgress) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (["txt", "md", "csv"].includes(ext)) return await file.text();
  if (ext === "docx") {
    const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return result.value;
  }
  if (ext === "pdf") {
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    let text = "";
    let ocrWorker = null;
    try {
      for (let i = 1; i <= pdf.numPages; i++) {
        onProgress?.(`PDF पृष्ठ ${i}/${pdf.numPages} वाचत आहे`);
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        let pageText = content.items.map(x => x.str).join(" ").trim();
        if (!pageText || pageText.length < 15) {
          const viewport = page.getViewport({ scale: 1.7 });
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          if (!ocrWorker) {
            ocrWorker = await createWorker(languages, 1, {
              logger: m => m.status === "recognizing text" && onProgress?.(`OCR ${i}/${pdf.numPages}: ${Math.round(m.progress * 100)}%`)
            });
          }
          const result = await ocrWorker.recognize(canvas);
          pageText = result.data.text;
        }
        text += `\n${pageText}\n`;
      }
    } finally {
      if (ocrWorker) await ocrWorker.terminate();
    }
    return text;
  }
  if (["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff"].includes(ext)) {
    const worker = await createWorker(languages, 1, {
      logger: m => m.status === "recognizing text" && onProgress?.(`OCR: ${Math.round(m.progress * 100)}%`)
    });
    try {
      const result = await worker.recognize(file);
      return result.data.text;
    } finally {
      await worker.terminate();
    }
  }
  throw new Error(`${file.name}: हा फाइल प्रकार समर्थित नाही. DOCX वापरा; जुना DOC प्रथम DOCX मध्ये बदला.`);
}

export default function App() {
  const [page, setPage] = useState("create");
  const [health, setHealth] = useState({});
  const [files, setFiles] = useState([]);
  const [pasteText, setPasteText] = useState("");
  const [language, setLanguage] = useState("mr");
  const [ocrLang, setOcrLang] = useState("eng+mar+hin");
  const [extracting, setExtracting] = useState(false);
  const [progress, setProgress] = useState("");
  const [infoMsg, setInfoMsg] = useState("");
  const [questions, setQuestions] = useState([]);
  const [title, setTitle] = useState("माझी MPSC सराव चाचणी");
  const [settings, setSettings] = useState({
    durationMinutes: 0,
    marksPerQuestion: 1,
    negativeMarks: 0,
    shuffleQuestions: false,
    language: "mr"
  });
  const [tests, setTests] = useState([]);
  const [results, setResults] = useState([]);
  const [session, setSession] = useState(null);
  const [qIndex, setQIndex] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [explanations, setExplanations] = useState({});
  const timerRef = useRef(null);
  const questionsCount = questions.length;

  useEffect(() => {
    api("/api/health").then(setHealth).catch(() => {});
    refreshLists();
  }, []);

  async function refreshLists() {
    try {
      setTests(await api("/api/tests"));
      setResults(await api("/api/results"));
    } catch {}
  }

  const duration = useMemo(() => Math.max(20, Math.ceil((questionsCount * 36) / 60)), [questionsCount]);

  async function handleExtract() {
    setError("");
    setInfoMsg("");
    if (!files.length && !pasteText.trim()) {
      return setError("कृपया किमान एक फाइल निवडा किंवा प्रश्न मजकूर पेस्ट करा.");
    }
    setExtracting(true);
    try {
      let all = pasteText.trim() ? `### पेस्ट केलेला मजकूर\n${pasteText.trim()}\n` : "";
      for (const file of files) {
        setProgress(`${file.name} वाचत आहे...`);
        all += `\n\n### ${file.name}\n` + await extractFile(file, ocrLang, setProgress);
      }
      if (!all.trim()) throw new Error("फाइलमधून मजकूर वाचता आला नाही.");
      setProgress(health.aiEnabled ? "AI प्रश्न ओळखत आहे..." : "पॅटर्न पार्सरने प्रश्न ओळखत आहे...");
      const form = new FormData();
      form.append("text", all);
      form.append("language", language);
      const data = await api("/api/extract", { method: "POST", body: form });
      if (!data.questions?.length) {
        throw new Error(data.message || "MCQ सापडले नाहीत. प्रश्न-पर्याय स्पष्ट असलेला मजकूर वापरा.");
      }
      if (!data.usedAI) {
        setInfoMsg("OPENAI_API_KEY सेट नसल्याने स्थानिक पॅटर्न पार्सर वापरून प्रश्न काढले आहेत. कृपया उत्तरसूची तपासा.");
      }
      setQuestions(data.questions);
      setPage("edit");
    } catch (e) {
      setError(e.message);
    } finally {
      setExtracting(false);
      setProgress("");
    }
  }

  function updateQuestion(id, patch) {
    setQuestions(qs => qs.map(q => (q.id === id ? { ...q, ...patch } : q)));
  }

  function addQuestion() {
    setQuestions(qs => [
      ...qs,
      {
        id: crypto.randomUUID(),
        question: "",
        options: ["", "", "", ""],
        answerIndex: 0,
        explanation: "",
        sourceText: "",
        needsReview: true
      }
    ]);
  }

  async function translateAll(target) {
    setBusy(true);
    setError("");
    try {
      const data = await api("/api/translate", {
        method: "POST",
        body: JSON.stringify({
          questions,
          language: target === "mr" ? "Marathi" : target === "hi" ? "Hindi" : "English"
        })
      });
      setQuestions(data.questions);
      setLanguage(target);
      setSettings(s => ({ ...s, language: target }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function saveTest() {
    if (!questions.length) return setError("प्रश्न नाहीत.");
    setBusy(true);
    setError("");
    try {
      const data = await api("/api/tests", {
        method: "POST",
        body: JSON.stringify({
          title,
          questions,
          settings: { ...settings, durationMinutes: settings.durationMinutes || duration }
        })
      });
      await refreshLists();
      await startTest(data.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function startTest(testId) {
    setError("");
    setInfoMsg("");
    try {
      const created = await api("/api/sessions", { method: "POST", body: JSON.stringify({ testId }) });
      const s = await api(`/api/sessions/${created.sessionId}`);
      setSession(s);
      setQIndex(0);
      setRemaining(s.remainingMs);
      setResult(null);
      setExplanations({});
      setPage("test");
    } catch (e) {
      setError(e.message);
    }
  }

  async function deleteTest(testId) {
    setError("");
    try {
      await api(`/api/tests/${testId}`, { method: "DELETE" });
      await refreshLists();
    } catch (e) {
      setError(e.message);
    }
  }

  async function openSavedResult(resultId) {
    setError("");
    setInfoMsg("");
    try {
      const data = await api(`/api/results/${resultId}`);
      setResult(data.result || null);
      setSession(s => (s ? { ...s, title: data.title } : { title: data.title }));
      setExplanations({});
      setPage("result");
    } catch (e) {
      setError(e.message);
    }
  }

  async function syncSession(action) {
    if (!session) return;
    try {
      const body = { answers: session.answers, marked: session.marked, action };
      const data = await api(`/api/sessions/${session.sessionId}`, { method: "PATCH", body: JSON.stringify(body) });
      setSession(s => ({ ...s, paused: data.paused }));
      setRemaining(data.remainingMs);
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => {
    if (page !== "test" || !session || session.status !== "active" || session.paused) return;
    timerRef.current = setInterval(() => {
      setRemaining(ms => {
        if (ms <= 1000) {
          clearInterval(timerRef.current);
          submitTest(true);
          return 0;
        }
        return ms - 1000;
      });
    }, 1000);
    return () => clearInterval(timerRef.current);
  }, [page, session?.sessionId, session?.paused]);

  async function submitTest(auto = false) {
    if (!session) return;
    clearInterval(timerRef.current);
    try {
      await api(`/api/sessions/${session.sessionId}`, {
        method: "PATCH",
        body: JSON.stringify({ answers: session.answers, marked: session.marked })
      });
      const r = await api(`/api/sessions/${session.sessionId}/submit`, {
        method: "POST",
        body: JSON.stringify({ autoSubmitted: auto })
      });
      setResult(r);
      if (auto || r.autoSubmitted) {
        setInfoMsg("वेळ संपल्यामुळे चाचणी आपोआप सबमिट झाली आहे.");
      }
      setSession(s => ({ ...s, status: "submitted" }));
      setPage("result");
      refreshLists();
    } catch (e) {
      setError(e.message);
    }
  }

  function answer(id, index) {
    setSession(s => ({ ...s, answers: { ...s.answers, [id]: index } }));
  }

  function clearAnswer(id) {
    setSession(s => {
      const next = { ...s.answers };
      delete next[id];
      return { ...s, answers: next };
    });
  }

  function toggleMark(id) {
    setSession(s => ({
      ...s,
      marked: s.marked.includes(id) ? s.marked.filter(x => x !== id) : [...s.marked, id]
    }));
  }

  async function explain(detail) {
    setBusy(true);
    setError("");
    try {
      const data = await api("/api/explain", {
        method: "POST",
        body: JSON.stringify({
          question: detail,
          language: language === "mr" ? "Marathi" : language === "hi" ? "Hindi" : "English"
        })
      });
      setExplanations(x => ({ ...x, [detail.id]: data }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function loadHistory() {
    await refreshLists();
    setPage("history");
  }

  const activeQ = session?.questions?.[qIndex] || null;
  const answeredCount = session ? Object.keys(session.answers || {}).length : 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="logo">S</div>
          <div>
            <b>Smart CBT</b>
            <small>Study • Practice • Improve</small>
          </div>
        </div>
        <div className="topRight">
          <span className={`statusPill ${health.aiEnabled ? "ok" : "warn"}`}>
            {health.aiEnabled ? "AI सक्रिय" : "Fallback मोड (API Key नाही)"}
          </span>
          <nav>
            <button className={page === "create" ? "active" : ""} onClick={() => setPage("create")}>नवीन टेस्ट</button>
            <button className={page === "history" ? "active" : ""} onClick={loadHistory}>टेस्ट इतिहास</button>
          </nav>
        </div>
      </header>

      <main>
        {error && (
          <div className="alert">
            <span>{error}</span>
            <button onClick={() => setError("")}>✕</button>
          </div>
        )}
        {infoMsg && (
          <div className="infoBanner">
            <span>{infoMsg}</span>
            <button onClick={() => setInfoMsg("")}>✕</button>
          </div>
        )}

        {page === "create" && (
          <section className="panel">
            <div className="eyebrow">CREATE YOUR TEST</div>
            <h1>तुमची CBT टेस्ट तयार करा</h1>
            <p className="muted">PDF, Word, text किंवा image मधून प्रश्न वाचून सराव चाचणी तयार करा.</p>

            <div className="grid2">
              <label className="field">
                टेस्टचे नाव
                <input value={title} onChange={e => setTitle(e.target.value)} />
              </label>
              <label className="field">
                प्रश्नांची भाषा
                <select value={language} onChange={e => setLanguage(e.target.value)}>
                  <option value="mr">मराठी</option>
                  <option value="hi">हिंदी</option>
                  <option value="en">English</option>
                  <option value="auto">मूळ भाषा / Auto</option>
                </select>
              </label>
            </div>

            <div className="upload">
              <div className="uploadIcon">⇧</div>
              <h3>फाइल अपलोड करा</h3>
              <p className="muted">PDF (टेक्स्ट/स्कॅन), DOCX, TXT, MD, CSV, JPG, PNG, WEBP</p>
              <input
                type="file"
                multiple
                accept=".pdf,.docx,.txt,.md,.csv,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff"
                onChange={e => setFiles([...e.target.files])}
              />
              {files.length > 0 && (
                <div className="fileList">
                  {files.map((f, i) => (
                    <div key={i}>
                      📄 {f.name} <small>{(f.size / 1024 / 1024).toFixed(2)} MB</small>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <label className="field">
              किंवा थेट प्रश्न मजकूर पेस्ट करा (ऐच्छिक)
              <textarea
                placeholder={"उदा.\n1. महाराष्ट्राची उपराजधानी कोणती?\nA) पुणे\nB) नागपूर\nC) नाशिक\nD) छत्रपती संभाजीनगर\nउत्तर: B"}
                value={pasteText}
                onChange={e => setPasteText(e.target.value)}
              />
            </label>

            <div className="grid2">
              <label className="field">
                OCR भाषा (स्कॅन PDF / Images)
                <select value={ocrLang} onChange={e => setOcrLang(e.target.value)}>
                  <option value="eng+mar+hin">मराठी + हिंदी + English</option>
                  <option value="mar">फक्त मराठी</option>
                  <option value="hin">फक्त हिंदी</option>
                  <option value="eng">English</option>
                  <option value="eng+hin">हिंदी + English</option>
                </select>
              </label>
              <div className="field">
                <span>मजकूर ओळख</span>
                <div className="hint">स्कॅन PDF पृष्ठे ब्राउझरमध्ये स्थानिक worker वापरून OCR केली जातात. प्रथमच भाषा डेटा डाउनलोड होऊ शकतो.</div>
              </div>
            </div>

            <button className="primary wide" disabled={extracting} onClick={handleExtract}>
              {extracting ? "प्रक्रिया सुरू आहे..." : "मजकूर वाचा आणि प्रश्न तयार करा"}
            </button>
            {progress && <div className="progress">{progress}</div>}
            <div className="note">
              टीप: जुनी .DOC फाइल आधी .DOCX मध्ये रूपांतरित करा. AI प्रश्न ओळखणे, भाषांतर व स्पष्टीकरणासाठी सर्व्हरवर OPENAI_API_KEY आवश्यक आहे; नसल्यास सुधारित fallback parser चालेल.
            </div>
          </section>
        )}

        {page === "edit" && (
          <section className="panel">
            <div className="eyebrow">QUESTION REVIEW</div>
            <h1>प्रश्न तपासा आणि संपादित करा</h1>
            <p className="muted">{questions.length} प्रश्न सापडले. प्रत्येक प्रश्नाचे उत्तर तपासा; उत्तर न ओळखल्यास स्वतः योग्य पर्याय निवडा.</p>

            <div className="toolbar">
              {health.aiEnabled && (
                <label className="field inline">
                  भाषांतर करा
                  <select onChange={e => e.target.value && translateAll(e.target.value)} defaultValue="">
                    <option value="">भाषा निवडा</option>
                    <option value="mr">मराठी</option>
                    <option value="hi">हिंदी</option>
                    <option value="en">English</option>
                  </select>
                </label>
              )}
              <button className="secondary" disabled={busy} onClick={addQuestion}>+ नवीन प्रश्न जोडा</button>
              <button className="secondary" onClick={() => setPage("create")}>← फाइल बदला</button>
            </div>

            {questions.map((q, i) => (
              <article className="questionEditor" key={q.id}>
                <div className="qhead">
                  <b>प्रश्न {i + 1}</b>
                  {q.needsReview && <span className="warning">तपासणे आवश्यक</span>}
                  <button className="dangerText" onClick={() => setQuestions(qs => qs.filter(x => x.id !== q.id))}>काढून टाका</button>
                </div>
                <textarea value={q.question} onChange={e => updateQuestion(q.id, { question: e.target.value })} />
                <div className="optionsEdit">
                  {q.options.map((op, j) => (
                    <label key={j} className="optionEdit">
                      <input
                        type="radio"
                        name={`ans-${q.id}`}
                        checked={q.answerIndex === j}
                        onChange={() => updateQuestion(q.id, { answerIndex: j, needsReview: false })}
                      />
                      <span>{String.fromCharCode(65 + j)}.</span>
                      <input
                        value={op}
                        onChange={e => updateQuestion(q.id, { options: q.options.map((v, k) => (k === j ? e.target.value : v)) })}
                      />
                    </label>
                  ))}
                </div>
                <label className="field">
                  स्पष्टीकरण (ऐच्छिक)
                  <textarea className="smallArea" value={q.explanation || ""} onChange={e => updateQuestion(q.id, { explanation: e.target.value })} />
                </label>
              </article>
            ))}

            <div className="settings">
              <h3>टेस्ट सेटिंग्ज</h3>
              <div className="grid3">
                <label className="field">
                  वेळ (मिनिटे)
                  <input
                    type="number"
                    min="20"
                    value={settings.durationMinutes || duration}
                    onChange={e => setSettings(s => ({ ...s, durationMinutes: Math.max(20, Number(e.target.value)) }))}
                  />
                  <small>Default: 36 सेकंद प्रति प्रश्न, किमान 20 मिनिटे</small>
                </label>
                <label className="field">
                  प्रति प्रश्न गुण
                  <input
                    type="number"
                    min="0"
                    step="0.25"
                    value={settings.marksPerQuestion}
                    onChange={e => setSettings(s => ({ ...s, marksPerQuestion: Number(e.target.value) }))}
                  />
                </label>
                <label className="field">
                  चुकीच्या उत्तरासाठी वजा गुण
                  <input
                    type="number"
                    min="0"
                    step="0.25"
                    value={settings.negativeMarks}
                    onChange={e => setSettings(s => ({ ...s, negativeMarks: Number(e.target.value) }))}
                  />
                </label>
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={settings.shuffleQuestions}
                  onChange={e => setSettings(s => ({ ...s, shuffleQuestions: e.target.checked }))}
                />
                प्रश्नांचा क्रम यादृच्छिक ठेवा
              </label>
            </div>

            <button className="primary wide" disabled={busy} onClick={saveTest}>
              {busy ? "जतन करत आहे..." : "टेस्ट जतन करा आणि सुरू करा"}
            </button>
          </section>
        )}

        {page === "test" && session && (
          <section className="panel">
            <div className="testTop">
              <div>
                <div className="eyebrow">CBT EXAM MODE</div>
                <h1>{session.title}</h1>
              </div>
              <div className="timerBox">
                <span className="timer">{formatTime(remaining)}</span>
                <button className="secondary" onClick={() => syncSession(session.paused ? "resume" : "pause")}>
                  {session.paused ? "पुढे सुरू करा" : "थांबवा (Pause)"}
                </button>
                <button className="primary" onClick={() => submitTest(false)}>टेस्ट सबमिट करा</button>
              </div>
            </div>

            <div className="palette">
              {session.questions.map((q, idx) => {
                const isAns = session.answers[q.id] !== undefined;
                const isMarked = session.marked.includes(q.id);
                return (
                  <button
                    key={q.id}
                    className={`qpill ${idx === qIndex ? "current" : ""} ${isAns ? "answered" : ""} ${isMarked ? "marked" : ""}`}
                    onClick={() => setQIndex(idx)}
                  >
                    {idx + 1}
                  </button>
                );
              })}
            </div>

            {activeQ && (
              <article className="questionCard">
                <div className="qhead">
                  <b>प्रश्न {qIndex + 1} / {session.questions.length}</b>
                  <button className="secondary" onClick={() => toggleMark(activeQ.id)}>
                    {session.marked.includes(activeQ.id) ? "★ पुनरावलोकनातून काढा" : "☆ पुनरावलोकनासाठी चिन्हांकित करा"}
                  </button>
                </div>
                <p className="qtext">{activeQ.question}</p>
                <div className="optionsList">
                  {activeQ.options.map((op, j) => (
                    <label key={j} className={`optionRow ${session.answers[activeQ.id] === j ? "selected" : ""}`}>
                      <input
                        type="radio"
                        name={`q-${activeQ.id}`}
                        checked={session.answers[activeQ.id] === j}
                        onChange={() => answer(activeQ.id, j)}
                      />
                      <b>{String.fromCharCode(65 + j)}.</b>
                      <span>{op}</span>
                    </label>
                  ))}
                </div>
                <div className="qactions">
                  <button className="secondary" disabled={qIndex === 0} onClick={() => setQIndex(i => Math.max(0, i - 1))}>
                    ← मागील प्रश्न
                  </button>
                  <button className="secondary" onClick={() => clearAnswer(activeQ.id)}>उत्तर पुसा</button>
                  <button
                    className="secondary"
                    disabled={qIndex >= session.questions.length - 1}
                    onClick={() => setQIndex(i => Math.min(session.questions.length - 1, i + 1))}
                  >
                    पुढील प्रश्न →
                  </button>
                </div>
              </article>
            )}

            <div className="footerBar">
              <span>उत्तरे दिलेले प्रश्न: <b>{answeredCount}</b> / {session.questions.length}</span>
              <button className="primary" onClick={() => submitTest(false)}>अंतिम सबमिट</button>
            </div>
          </section>
        )}

        {page === "result" && result && (
          <section className="panel">
            <div className="eyebrow">PERFORMANCE REPORT</div>
            <h1>{session?.title || "निकाल"}</h1>
            <div className="statsGrid">
              <div className="statCard"><span>गुण</span><b>{result.score} / {result.maxScore}</b></div>
              <div className="statCard ok"><span>बरोबर</span><b>{result.correct}</b></div>
              <div className="statCard bad"><span>चूक</span><b>{result.wrong}</b></div>
              <div className="statCard skip"><span>सोडवलेले नाहीत</span><b>{result.skipped}</b></div>
            </div>

            {(result.details || []).map((d, idx) => {
              const exp = explanations[d.id];
              return (
                <article className="reviewCard" key={d.id}>
                  <div className="qhead">
                    <b>प्रश्न {idx + 1}</b>
                    {health.aiEnabled && (
                      <button className="secondary" disabled={busy} onClick={() => explain(d)}>
                        {exp ? "स्पष्टीकरण पुन्हा पहा" : "AI स्पष्टीकरण"}
                      </button>
                    )}
                  </div>
                  <p className="qtext">{d.question}</p>
                  <div className="optionsList">
                    {d.options.map((op, j) => {
                      const isRight = d.answerIndex === j;
                      const isPicked = d.selected === j;
                      const cls = isRight ? "correctOpt" : isPicked ? "wrongOpt" : "";
                      return (
                        <div key={j} className={`optionRow static ${cls}`}>
                          <b>{String.fromCharCode(65 + j)}.</b>
                          <span>{op}</span>
                          {isRight && <small className="badge okBadge">योग्य उत्तर</small>}
                          {isPicked && !isRight && <small className="badge badBadge">तुमचे उत्तर</small>}
                        </div>
                      );
                    })}
                  </div>
                  {d.explanation && <p className="expNote"><b>नोंद:</b> {d.explanation}</p>}
                  {exp && (
                    <div className="aiBox">
                      <p><b>सारांश:</b> {exp.summary}</p>
                      {Array.isArray(exp.options) && (
                        <ul className="aiList">
                          {exp.options.map((o, k) => (
                            <li key={k}>
                              <b>{String.fromCharCode(65 + (o.index ?? k))}.</b> [{o.verdict}] {o.explanation}
                            </li>
                          ))}
                        </ul>
                      )}
                      {Array.isArray(exp.sources) && exp.sources.length > 0 && (
                        <div className="sources">
                          <b>संदर्भ:</b>{" "}
                          {exp.sources.map((s, si) => (
                            <a key={si} href={s.url} target="_blank" rel="noreferrer">{s.title || s.url}</a>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </section>
        )}

        {page === "history" && (
          <section className="panel">
            <div className="eyebrow">SAVED TESTS & SCORES</div>
            <h1>टेस्ट इतिहास</h1>
            <h3>जतन केलेल्या टेस्ट</h3>
            {!tests.length ? (
              <p className="muted">अद्याप कोणतीही टेस्ट जतन केलेली नाही.</p>
            ) : (
              <div className="listStack">
                {tests.map(t => (
                  <div className="listItem" key={t.id}>
                    <div>
                      <b>{t.title}</b>
                      <div className="muted smallText">{new Date(t.created_at).toLocaleString("mr-IN")}</div>
                    </div>
                    <div className="rowBtns">
                      <button className="primary" onClick={() => startTest(t.id)}>सुरू करा</button>
                      <button className="dangerText" onClick={() => deleteTest(t.id)}>हटवा</button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <h3 className="mt24">मागील निकाल</h3>
            {!results.length ? (
              <p className="muted">अद्याप कोणताही निकाल उपलब्ध नाही.</p>
            ) : (
              <div className="listStack">
                {results.map(r => (
                  <div className="listItem" key={r.id}>
                    <div>
                      <b>{r.title}</b>
                      <div className="muted smallText">
                        गुण: {r.score} | बरोबर: {r.correct}, चूक: {r.wrong}, सोडवलेले: {r.skipped} / {r.total}
                      </div>
                    </div>
                    <button className="secondary" onClick={() => openSavedResult(r.id)}>तपशील पहा</button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
