// ENERCON PM·IA — Backend proxy para Google Sheets y endpoint IA (OpenAI)
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
dotenv.config();

const app = express();
app.use(cors()); // Access-Control-Allow-Origin: *
app.use(express.json({ limit: "2mb" }));

// Sirve el frontend desde /public
app.use(express.static("public"));

/* ----------------- Utilidades CSV -> JSON ----------------- */
function splitCSVLine(str) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"') {
      if (q && str[i + 1] === '"') { cur += '"'; i++; }
      else { q = !q; }
    } else if (ch === "," && !q) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}
function csvToJson(text) {
  const rows = text.replace(/\r/g, "").split("\n").filter(Boolean);
  if (!rows.length) return { headers: [], rows: [] };
  const headers = splitCSVLine(rows.shift()).map(h => h.trim());
  const data = rows.map(line => {
    const cols = splitCSVLine(line);
    const obj = {};
    headers.forEach((h, i) => obj[h] = cols[i] ?? "");
    return obj;
  });
  return { headers, rows: data };
}

/* ----------------- Proxy Google Sheets (CORS) ----------------- */
// GET /api/gs?sheetId=...&sheet=...&tq=select%20*
app.get("/api/gs", async (req, res) => {
  try {
    const { sheetId, sheet, tq } = req.query;
    if (!sheetId || !sheet) {
      return res.status(400).json({ error: "sheetId y sheet son requeridos" });
    }
    const base = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq`;
    const url = `${base}?tqx=out:csv&sheet=${encodeURIComponent(sheet)}${
      tq ? "&tq=" + encodeURIComponent(tq) : ""
    }`;

    const r = await fetch(url);
    if (!r.ok) {
      const body = await r.text();
      return res.status(r.status).send(body);
    }
    const csv = await r.text();
    const parsed = csvToJson(csv);

    // Opcional: cache ligero
    res.set("Cache-Control", "public, max-age=60, s-maxage=60");
    res.json(parsed);
  } catch (e) {
    res.status(500).json({ error: "fetch_failed", details: e.message });
  }
});

/* ----------------- IA: Predicciones en backend ----------------- */
function complexityWeight(cx = "") {
  const s = cx.toLowerCase();
  if (s.includes("alta")) return 1.4;
  if (s.includes("media")) return 1.15;
  return 1.0;
}
function profileWeight(p = "") {
  const s = p.toLowerCase();
  if (s.startsWith("sen")) return 0.9;
  if (s.includes("semi") || s.includes("mid")) return 1.0;
  return 1.15;
}
function heuristicPredict(t) {
  const sp = Number(t.story_points ?? t.sp ?? 2) || 2;
  const base = sp * 1.2;
  const k = complexityWeight(t.complexity) * profileWeight(t.profile);
  const out = Math.max(1, +(base * k).toFixed(1));
  return out;
}

// POST /api/predict  { tasks:[{key,summary,story_points,complexity,assignee,profile,estimate_h,logged_h}], model?, temperature? }
app.post("/api/predict", async (req, res) => {
  const { tasks = [], model = process.env.OPENAI_MODEL || "gpt-4o-mini", temperature = 0.2 } = req.body || {};
  const key = process.env.OPENAI_API_KEY;

  // Fallback si no hay llave
  if (!key) {
    return res.json({
      source: "heuristic",
      results: tasks.map(t => ({
        key: t.key,
        predicted_hours: heuristicPredict(t),
        confidence: 0.6,
        rationale: "Heurística local (sin OPENAI_API_KEY)"
      }))
    });
  }

  // Llamada a OpenAI (JSON estricto)
  const payload = {
    model,
    temperature: Number(temperature) || 0.2,
    messages: [
      {
        role: "system",
        content:
          'Eres un asistente de planificación Agile. Responde SOLO JSON válido. Esquema: [{"key":"ENER-123","predicted_hours":12.5,"confidence":0.78,"rationale":"texto"}]'
      },
      {
        role: "user",
        content: JSON.stringify({
          tasks: tasks.map(t => ({
            key: t.key,
            summary: t.summary,
            story_points: t.story_points ?? t.sp,
            complexity: t.complexity,
            assignee: t.assignee,
            profile: t.profile,
            estimate_h: t.estimate_h ?? t.est,
            logged_h: t.logged_h ?? t.log
          }))
        })
      }
    ],
    response_format: { type: "json_object" }
  };

  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify(payload)
    });
    const d = await r.json();
    const txt = d?.choices?.[0]?.message?.content || "{}";

    let arr;
    try {
      const obj = JSON.parse(txt);
      arr = Array.isArray(obj) ? obj : (obj.results || obj.items || []);
    } catch {
      arr = null;
    }

    if (!Array.isArray(arr) || !arr.length) {
      // Fallback heurístico si no hubo JSON legible
      return res.json({
        source: "heuristic",
        results: tasks.map(t => ({
          key: t.key,
          predicted_hours: heuristicPredict(t),
          confidence: 0.6,
          rationale: "Heurística local (fallback)"
        }))
      });
    }

    res.json({ source: "openai", results: arr });
  } catch (e) {
    res.json({
      source: "heuristic",
      results: tasks.map(t => ({
        key: t.key,
        predicted_hours: heuristicPredict(t),
        confidence: 0.6,
        rationale: "Heurística local (error en API)"
      }))
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`ENERCON PM·IA backend listo: http://localhost:${PORT}`);
});
