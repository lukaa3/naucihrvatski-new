/* ============================================================
   Nauči hrvatski — Cloudflare Worker
   Serves the site, proxies /api/chat to Gemini, and sends
   reminder notifications (/api/push/*, plus an hourly cron), and
   reads Croatian aloud with a natural voice (/api/tts).
   Works both as a Pages advanced-mode _worker.js and as a
   Worker with static assets.
   The API key lives in the GEMINI_API_KEY environment variable
   and never reaches the browser.
   ============================================================ */

// Current models only (Google's model list, Oct 2026). The Flash-Lite ones are
// cheaper and have their own separate free-tier limits, so they make good backups.
const MODEL_CHAIN  = ["gemini-3.6-flash", "gemini-3.8-flash", "gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite"];
// Backups when every free Gemini model is used up for the day:
// Groq (free account, very fast — needs the GROQ_API_KEY secret) and
// Cloudflare's own AI (free daily allowance, needs the "ai" binding in wrangler.jsonc).
const GROQ_CHAIN   = ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "qwen/qwen3-32b"];
const CF_CHAIN     = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/google/gemma-3-12b-it"];
const CALL_TIMEOUT = 25000;                 // a model that hangs is skipped, not waited on

// When a model runs out of free-tier quota it stays exhausted for hours.
// Remember which one is working so every later request doesn't waste a
// round-trip re-checking the dead one, but retry the preferred model
// periodically in case quota has reset.
const NO_THINKING = new Set();   // models that 400 on thinkingConfig
let WORKING_MODEL = null;
let WORKING_SINCE = 0;
const RECHECK_MS = 15 * 60 * 1000;
const ALLOWED      = new Set(MODEL_CHAIN);

const MAX_MESSAGES    = 40;
const MAX_TOTAL_CHARS = 24000;
const MAX_OUTPUT      = 8192;
const WINDOW_MS       = 60000;
const MAX_PER_WINDOW  = 60;
const MAX_PER_DAY     = 1500;

// Best-effort: Workers isolates are recycled, so this slows casual abuse
// rather than stopping a determined attacker.
const minute = new Map(), day = new Map();

// Each part of the app has its own count, so translating can't use up the AI's turns (or the other way round).
function rateLimit(ip, kind = "ai", perMin = MAX_PER_WINDOW, perDay = MAX_PER_DAY){
  ip = kind + ":" + ip;
  const now = Date.now();
  const m = minute.get(ip) || { n:0, t:now };
  if(now - m.t > WINDOW_MS){ m.n = 0; m.t = now; }
  m.n++; minute.set(ip, m);
  if(m.n > perMin) return "Too fast. Wait a minute and try again.";

  const d = day.get(ip) || { n:0, t:now };
  if(now - d.t > 86400000){ d.n = 0; d.t = now; }
  d.n++; day.set(ip, d);
  if(d.n > perDay) return "Daily limit for this site reached. Try again tomorrow.";

  if(minute.size > 5000) minute.clear();
  if(day.size > 5000) day.clear();
  return null;
}

const json = (code, obj) => new Response(JSON.stringify(obj), {
  status: code,
  headers: { "Content-Type":"application/json", "Cache-Control":"no-store" }
});

function classify(status, detail){
  const d = String(detail || "");
  if(/API key not valid|API_KEY_INVALID/i.test(d))
    return "KEY_INVALID: GEMINI_API_KEY is not a valid key. Check for a stray space or a deleted key, then redeploy.";
  if(/API key expired|API_KEY_EXPIRED/i.test(d))
    return "KEY_EXPIRED: this key has expired. Create a new one in Google AI Studio.";
  if(/SERVICE_DISABLED|has not been used in project|is disabled/i.test(d))
    return "API_DISABLED: the Generative Language API isn't enabled for this key's project.";
  if(/PERMISSION_DENIED|caller does not have permission/i.test(d))
    return "PERMISSION: the key exists but isn't allowed to call this API.";
  if(/billing/i.test(d)) return "BILLING: this project needs billing enabled.";
  if(/quota|RESOURCE_EXHAUSTED/i.test(d) || status === 429)
    return "QUOTA: the free-tier quota for this model is used up. It resets daily at midnight Pacific.";
  if(status === 503 || status === 500)
    return "BUSY: Gemini was temporarily overloaded. This usually clears in a few seconds — try again.";
  if(/not found|NOT_FOUND/i.test(d) || status === 404)
    return "MODEL: this key can't access that model.";
  return "UPSTREAM_" + status + ": Gemini rejected the request.";
}

function originOk(request, env){
  const configured = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).filter(Boolean);
  const src = request.headers.get("origin") || request.headers.get("referer") || "";
  if(!src) return false;
  let host;
  try { host = new URL(src).hostname; } catch(e){ return false; }

  // Always allow the host the request was actually made to (this site),
  // plus Cloudflare's *.pages.dev preview deploys of the same project.
  const self = new URL(request.url).hostname;
  if(host === self) return true;
  if(configured.some(a => { try { return new URL(a).hostname === host; } catch(e){ return false; } })) return true;
  // Cloudflare preview deploys look like <hash>.<project>.pages.dev,
  // so compare the label immediately before .pages.dev.
  if(/\.pages\.dev$/.test(host) && /\.pages\.dev$/.test(self)){
    const proj = n => { const p = n.replace(/\.pages\.dev$/, "").split("."); return p[p.length - 1]; };
    if(proj(host) === proj(self)) return true;
  }
  return false;
}

async function handleGet(request, env){
  const url = new URL(request.url);
  if(url.searchParams.has("ping")){
    const base = {
      ok: true, deployed: true,
      keyConfigured: !!env.GEMINI_API_KEY,
      originAllowed: originOk(request, env),
      model: MODEL_CHAIN[0],
      platform: "cloudflare"
    };
    if(url.searchParams.has("live") && env.GEMINI_API_KEY){
      try{
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_CHAIN[0]}:generateContent`, {
            method:"POST",
            headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
            body: JSON.stringify({ contents:[{ role:"user", parts:[{ text:"hi" }] }],
                                   generationConfig:{ maxOutputTokens:256 } })
          });
        if(r.ok) base.keyWorks = true;
        else {
          let detail = "";
          try { const j = await r.json(); detail = (j.error && j.error.message) || ""; } catch(e){}
          base.keyWorks = false;
          base.keyProblem = classify(r.status, detail);
        }
      }catch(e){ base.keyWorks = false; base.keyProblem = "NETWORK: couldn't reach Google."; }
    }
    return json(200, base);
  }
  return json(405, { error: "Method not allowed" });
}

async function handlePost(request, env, ctx){
  const bg = p => { if(p && ctx && ctx.waitUntil) ctx.waitUntil(p); };

  if(!originOk(request, env)) return json(403, { error: "Forbidden" });
  if(!env.GEMINI_API_KEY && !env.GROQ_API_KEY && !env.AI) return json(500, { error: "Server is not configured yet." });

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const limited = rateLimit(ip);
  if(limited) return json(429, { error: limited });

  let body;
  try { body = await request.json(); } catch(e){ return json(400, { error:"Bad JSON" }); }

  const system   = typeof body.system === "string" ? body.system : "";
  const messages = Array.isArray(body.messages) ? body.messages : null;
  const asked    = ALLOWED.has(body.model) ? body.model : MODEL_CHAIN[0];
  const maxOut   = Math.min(MAX_OUTPUT, Math.max(256, Number(body.maxTokens) || 2048));

  if(!messages || !messages.length)  return json(400, { error:"No messages" });
  if(messages.length > MAX_MESSAGES) return json(400, { error:"Conversation too long" });

  let total = system.length;
  for(const m of messages){
    if(!m || typeof m.content !== "string") return json(400, { error:"Bad message" });
    total += m.content.length;
  }
  if(total > MAX_TOTAL_CHARS) return json(413, { error:"Prompt too large" });

  // Gemini rejects the whole request if any part is empty, if roles don't
  // alternate, or if the history opens on a model turn. Normalise all three.
  const contents = [];
  for(const m of messages){
    if(!m || typeof m.content !== "string") continue;
    const text = m.content.trim();
    if(!text) continue;                                  // empty part = instant 400
    const role = (m.role === "assistant" || m.role === "model") ? "model" : "user";
    const last = contents[contents.length - 1];
    if(last && last.role === role){                      // merge same-role runs
      last.parts[0].text += "\n\n" + text;
      continue;
    }
    contents.push({ role, parts: [{ text }] });
  }
  while(contents.length && contents[0].role !== "user") contents.shift();
  if(contents.length && contents[contents.length - 1].role !== "user"){
    contents.pop();                                      // must end on the user's turn
  }
  if(!contents.length) return json(400, { error: "No usable messages after cleanup." });

  const baseConfig = {
    maxOutputTokens: maxOut,
    temperature: typeof body.temperature === "number"
      ? Math.min(1.5, Math.max(0, body.temperature)) : 0.85
  };
  const payloadFor = model => {
    const p = { contents, generationConfig: { ...baseConfig } };
    // Only send thinkingConfig to models known to accept it. Once a model
    // rejects it we remember, so we never pay the retry round-trip twice.
    // Gemini 3 models think at "medium" by default, which makes every reply slow —
    // "minimal" is their "don't think" setting. Older models use a budget of 0 instead.
    if(!NO_THINKING.has(model)) p.generationConfig.thinkingConfig = /^gemini-3/.test(model) ? { thinkingLevel: "minimal" } : { thinkingBudget: 0 };
    if(/^gemini-3/.test(model)) delete p.generationConfig.temperature;   // Google advises leaving it at the default for Gemini 3
    if(system && system.trim()) p.system_instruction = { parts: [{ text: system.trim() }] };
    return p;
  };

  const wantStream = body.stream === true;

  const send = (m, p, streaming) => fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${m}:` +
      (streaming ? "streamGenerateContent?alt=sse" : "generateContent"), {
      method:"POST",
      headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(p)
    });

  // Gemini streams Server-Sent Events. Unwrap them into plain text chunks so the browser
  // can just read(). Resolves only once real text has arrived (null = the reply was empty),
  // so a model that says "OK" and then nothing never reaches the learner.
  async function openStream(upstream){
    const reader = upstream.body.getReader(), dec = new TextDecoder(), enc = new TextEncoder();
    let buf = "", ended = false;
    const read = async () => {                            // next piece of text, or null at the end
      while(!ended){
        const { done, value } = await reader.read();
        if(done){ ended = true; buf += "\n"; } else buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n"); buf = lines.pop();
        let out = "";
        for(const line of lines){
          if(!line.startsWith("data:")) continue;
          try{ out += ((((JSON.parse(line.slice(5)).candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || "").join(""); }catch(e){}
        }
        if(out) return out;
      }
      return null;
    };
    const first = await read();
    if(first == null) return null;
    return new ReadableStream({
      start(c){ c.enqueue(enc.encode(first)); },
      async pull(c){ try{ const t = await read(); if(t == null) c.close(); else c.enqueue(enc.encode(t)); }catch(e){ console.error("stream broke:", e && e.message); c.error(e); } },
      cancel(){ return reader.cancel().catch(() => {}); }
    });
  }

  // Same question asked before (like the meaning of today's word)? Answer from storage.
  const cacheKey = typeof body.cache === "string" && /^[\w:.\- čćšžđČĆŠŽĐ']{3,120}$/.test(body.cache) ? "ai:" + body.cache : null;
  const reply = (text, model) => wantStream
    ? new Response(text, { status: 200, headers: { "Content-Type":"text/plain; charset=utf-8", "Cache-Control":"no-store", "X-Model-Used": model } })
    : json(200, { text, model });
  if(cacheKey && env.PUSH){
    const hit = await env.PUSH.get(cacheKey).catch(() => null);
    if(hit) return reply(hit, "cache");
  }
  const remember = text => { if(cacheKey && env.PUSH && text) return env.PUSH.put(cacheKey, text, { expirationTtl: 90 * 86400 }).catch(() => {}); };

  const waits = await chatWaits(env);
  const now = Date.now();
  let changed = false;
  const park = (route, status, detail, retryAfter) => {
    const until = chatWaitUntil(status, detail, retryAfter, Date.now());
    if(until){ waits[route] = until; changed = true; }
  };
  const saveLater = () => { if(changed && env.PUSH) return env.PUSH.put("chat:wait", JSON.stringify(cleanWaits(waits)), { expirationTtl: 2 * 86400 }).catch(() => {}); };

  // Every route that might answer, best Croatian first, skipping ones known to be used up.
  const routes = [];
  if(env.GEMINI_API_KEY){
    const first = (body.model && ALLOWED.has(body.model)) ? body.model : (WORKING_MODEL || asked);
    [first, ...MODEL_CHAIN].forEach(m => { if(!routes.some(r => r.id === "g:" + m)) routes.push({ kind:"gemini", m, id:"g:" + m }); });
  }
  if(env.GROQ_API_KEY) GROQ_CHAIN.forEach(m => routes.push({ kind:"groq", m, id:"q:" + m }));
  if(env.AI) CF_CHAIN.forEach(m => routes.push({ kind:"cf", m, id:"c:" + m }));
  let live = routes.filter(r => !(waits[r.id] > now));
  if(!live.length) live = routes.slice(-1);        // everything parked: still try the last one rather than give up

  let best = null;
  const rank = s => s === 429 ? 4 : (s === 503 || s === 500 || s === 502) ? 3 : s === 404 ? 1 : 2;
  const note = (r, status, detail) => { if(!best || rank(status) > rank(best.status)) best = { status, detail, model: r.m }; };

  // One try at one model: a finished Response, or null if it said no.
  const attempt = async r => {
    try{
      if(r.kind !== "gemini"){
        const out = await askOther(env, r, system, contents, maxOut, baseConfig.temperature);
        if(out.text) return { text: out.text, r };
        park(r.id, out.status, out.detail, out.retryAfter); note(r, out.status || 502, out.detail || "");
        return null;
      }
      const m = r.m, streaming = wantStream && !cacheKey;
      let payload = payloadFor(m);
      let res = await withTimeout(send(m, payload, streaming));
      if(res.status === 400 && payload.generationConfig.thinkingConfig){
        NO_THINKING.add(m);
        payload = payloadFor(m);
        res = await withTimeout(send(m, payload, streaming));
      }
      if(!res.ok){
        let detail = "";
        try { const j = await res.clone().json(); detail = (j.error && j.error.message) || ""; } catch(e){}
        console.warn(`${m} failed: ${res.status} ${detail}`);
        note(r, res.status, detail);
        park(r.id, res.status, detail, res.headers.get("retry-after"));
        if(WORKING_MODEL === m) WORKING_MODEL = null;
        return null;
      }
      if(streaming){
        const st = await withTimeout(openStream(res));
        if(!st){ note(r, 502, "EMPTY"); return null; }
        return { stream: st, r };
      }
      const pick = d => { const c = (d.candidates || [])[0]; return { c, t: (((c || {}).content || {}).parts || []).map(p => p.text || "").join("").trim() }; };
      let { c, t } = pick(await withTimeout(res.json()));
      if(c && c.finishReason === "MAX_TOKENS" && maxOut < MAX_OUTPUT){
        const bigger = payloadFor(m);
        bigger.generationConfig.maxOutputTokens = MAX_OUTPUT;
        const r2 = await withTimeout(send(m, bigger, false));
        if(r2.ok) ({ c, t } = pick(await withTimeout(r2.json())));
      }
      if(!t || (c && c.finishReason === "MAX_TOKENS")){
        note(r, 502, c && c.finishReason === "SAFETY" ? "SAFETY" : "EMPTY");
        return null;                                  // an empty or cut-off reply: let the next model try
      }
      return { text: t, r };
    }catch(err){
      console.warn(`${r.id} error:`, err && err.message);
      park(r.id, 503, String(err && err.message), null);
      note(r, 503, "timeout");
      return null;
    }
  };

  // Don't sit and wait for a slow model: after a few seconds the next one starts too,
  // and the first real answer wins. At most three run at once.
  const HEDGE_MS = maxOut <= 2500 ? 3500 : 9000;
  const win = await new Promise(done => {
    let i = 0, over = false, timer = null; const running = new Map();
    const next = () => {
      clearTimeout(timer); if(over) return;
      if(i < live.length && running.size < 3){
        const r = live[i++]; running.set(r.id, Date.now());
        attempt(r).then(x => {
          const t0 = running.get(r.id); running.delete(r.id);
          if(over){ if(x && x.stream) x.stream.cancel().catch(() => {}); return; }
          if(!x) return next();
          over = true; clearTimeout(timer);
          // the ones that were too slow get a two-minute break, so the next question starts with a quick one
          running.forEach((t, id) => { if(t < t0 && !(waits[id] > Date.now())){ waits[id] = Date.now() + 120000; changed = true; } });
          done(x);
        });
      }
      if(i < live.length) timer = setTimeout(next, HEDGE_MS);
      else if(!running.size){ over = true; done(null); }
    };
    next();
  });
  if(win){
    if(win.r.kind === "gemini" && win.r.m !== WORKING_MODEL){ WORKING_MODEL = win.r.m; WORKING_SINCE = Date.now(); }
    bg(saveLater());
    if(win.stream) return new Response(win.stream, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Model-Used": win.r.m, "X-Accel-Buffering": "no" }
    });
    bg(remember(win.text));
    return reply(win.text, win.r.m);
  }
  bg(saveLater());
  const b = best || { status: 502, detail: "" };
  console.error("All models failed. Most useful error:", b.model, b.status, b.detail);
  return json(b.status === 429 ? 429 : 502, { error: classify(b.status, b.detail) });
}

/* ---- helpers for the AI routes ---- */
function withTimeout(p, ms = CALL_TIMEOUT){
  return Promise.race([p, new Promise((_, no) => setTimeout(() => { const e = new Error("timed out"); e.name = "TimeoutError"; no(e); }, ms))]);
}
const CHAT_WAIT = {};
async function chatWaits(env){
  if(env.PUSH && (!CHAT_WAIT._t || Date.now() - CHAT_WAIT._t > 60000)){
    try{ Object.assign(CHAT_WAIT, JSON.parse(await env.PUSH.get("chat:wait") || "{}")); }catch(e){}
    CHAT_WAIT._t = Date.now();
  }
  return CHAT_WAIT;
}
function cleanWaits(w){ const o = {}; Object.keys(w).forEach(k => { if(k !== "_t" && w[k] > Date.now()) o[k] = w[k]; }); return o; }
// how long to leave a model alone after it says no
function chatWaitUntil(status, detail, retryAfter, now){
  const d = String(detail || "");
  if(status === 404 || (status === 400 && /not found|not supported|does not exist|decommissioned|model/i.test(d))) return now + 86400000;
  if(status === 401 || status === 403) return now + 3600000;
  if(status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(d)){
    if(/PerDay|per day|daily|tokens per day|TPD|RPD/i.test(d)) return nextPacificMidnight(now);
    const ra = Number(retryAfter);
    const m = /"retryDelay"\s*:\s*"(\d+)/.exec(d) || /try again in (\d+(?:\.\d+)?)s/i.exec(d);
    return now + Math.min(3600, ra || (m ? Math.ceil(+m[1]) + 1 : 60)) * 1000;
  }
  if(status >= 500) return now + 60000;
  return 0;
}
// Groq and Cloudflare's AI both take OpenAI-style messages
async function askOther(env, r, system, contents, maxOut, temperature){
  const messages = [];
  if(system && system.trim()) messages.push({ role: "system", content: system.trim() });
  contents.forEach(c => messages.push({ role: c.role === "model" ? "assistant" : "user", content: c.parts[0].text }));
  if(r.kind === "groq"){
    const res = await withTimeout(fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_API_KEY },
      body: JSON.stringify({ model: r.m, messages, temperature, max_completion_tokens: Math.min(maxOut, 8000) })
    }));
    if(!res.ok){
      let detail = ""; try{ const j = await res.json(); detail = (j.error && (j.error.message || j.error.code)) || ""; }catch(e){}
      console.warn(`groq ${r.m} failed: ${res.status} ${detail}`);
      return { status: res.status, detail, retryAfter: res.headers.get("retry-after") };
    }
    const j = await res.json();
    const text = String((((j.choices || [])[0] || {}).message || {}).content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    return text ? { text } : { status: 502, detail: "EMPTY" };
  }
  // Cloudflare Workers AI
  const out = await withTimeout(env.AI.run(r.m, { messages, max_tokens: Math.min(maxOut, 4096), temperature }));
  const text = String((out && (out.response || (out.result && out.result.response))) || "").trim();
  return text ? { text } : { status: 502, detail: "EMPTY" };
}

/* ============================================================
   NATURAL VOICE — /api/tts
   Gemini's speech models read Croatian with a natural voice. Every clip is
   kept in Cloudflare's cache, so the same sentence is only ever made once.
   ============================================================ */
const TTS_MODELS = ["gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"];  // each has its own daily allowance
const TTS_VOICE  = "Kore";                                 // default
const TTS_VOICES = new Set(["Kore", "Aoede", "Leda", "Charon", "Orus", "Fenrir", "Puck"]);
const TTS_MAX    = 1800;

function wavFromPcm(pcm, rate){
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, t) => { for(let i = 0; i < t.length; i++) h.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); str(8, "WAVE");
  str(12, "fmt "); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  str(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length); out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44);
  return out;
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function ttsKvKey(voice, text){
  return "tts:" + hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(voice + "|" + text)));
}
const wavResponse = (buf, extra) => new Response(buf, { headers: Object.assign({
  "Content-Type":"audio/wav", "Cache-Control":"public, max-age=31536000, immutable" }, extra || {}) });

// When Google says a model's free allowance is used up, remember it, so the next taps
// don't each wait for three refusals before getting an answer.
const TTS_WAIT = {};                                          // model -> time it can be tried again
function nextPacificMidnight(now){                            // Google's daily allowance resets at midnight Pacific
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone:"America/Los_Angeles", hourCycle:"h23",
    hour:"numeric", minute:"numeric", second:"numeric" }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return now + (86400 - ((+p.hour % 24) * 3600 + +p.minute * 60 + +p.second)) * 1000 + 60000;
}
function waitFromError(status, text, now){
  if(status === 404 || status === 400 && /not (found|supported)/i.test(text)) return now + 86400000;   // model not available to this key
  if(status !== 429 && !/RESOURCE_EXHAUSTED/.test(text)) return 0;
  if(/PerDay|per day|daily/i.test(text)) return nextPacificMidnight(now);
  const m = /"retryDelay"\s*:\s*"(\d+)/.exec(text);
  return now + Math.min(600, m ? +m[1] + 1 : 60) * 1000;
}
async function ttsWaits(env){
  if(env.PUSH && !TTS_WAIT._loaded){
    try{ Object.assign(TTS_WAIT, JSON.parse(await env.PUSH.get("tts:wait") || "{}")); }catch(e){}
    TTS_WAIT._loaded = Date.now();
  }
  if(TTS_WAIT._loaded && Date.now() - TTS_WAIT._loaded > 60000) TTS_WAIT._loaded = 0;   // re-read now and then (other copies of the worker)
  return TTS_WAIT;
}
async function otherVoiceClip(env, text, skip){
  if(!env.PUSH) return null;
  const vs = TTS_VOICE === skip ? [] : [TTS_VOICE];
  TTS_VOICES.forEach(v => { if(v !== skip && !vs.includes(v)) vs.push(v); });
  const got = await Promise.all(vs.map(async v => [v, await env.PUSH.get(await ttsKvKey(v, text), "arrayBuffer")]));
  const hit = got.find(x => x[1]);
  return hit ? { voice: hit[0], buf: hit[1] } : null;
}

async function handleTts(request, env, ctx){
  if(request.method !== "POST") return json(405, { error:"Method not allowed" });
  if(!originOk(request, env)) return json(403, { error:"Forbidden" });
  if(!env.GEMINI_API_KEY) return json(500, { error:"NOKEY" });
  let body; try{ body = await request.json(); }catch(e){ return json(400, { error:"Bad JSON" }); }
  if(Array.isArray(body.queue)){
    if(!env.PUSH) return json(200, { queued: 0 });
    const v = TTS_VOICES.has(body.voice) ? body.voice : TTS_VOICE;
    return json(200, { queued: await ttsQueueAdd(env, body.queue.slice(0, 40), v) });
  }
  const text = String(body.text || "").replace(/\s+/g, " ").trim();
  if(!text) return json(400, { error:"No text" });
  if(text.length > TTS_MAX) return json(413, { error:"Too long" });
  const voice = TTS_VOICES.has(body.voice) ? body.voice : TTS_VOICE;

  // Already made? Kept for good in KV — each sentence is made only once, ever.
  const kvKey = await ttsKvKey(voice, text);
  if(env.PUSH){
    const stored = await env.PUSH.get(kvKey, "arrayBuffer");
    if(stored) return wavResponse(stored, { "X-From":"kv" });
  }

  const now = Date.now();
  const waits = await ttsWaits(env);
  const models = TTS_MODELS.filter(m => !(waits[m] > now));
  const quotaUntil = () => Math.min(...TTS_MODELS.map(m => waits[m] || 0)) || 0;
  const fallback = async () => {
    // Couldn't make it right now: any other voice that already said this sentence
    // is still much better than the phone's robot voice.
    if(body.strict) return null;                        // trying out a voice: only that voice will do
    const o = await otherVoiceClip(env, text, voice);
    return o ? wavResponse(o.buf, { "Cache-Control":"no-store", "X-Fallback-Voice": o.voice, "X-Quota-Until": String(quotaUntil()) }) : null;
  };

  // "only if it's already made" (getting a page ready, or the allowance is used up): never spends anything
  if(body.only || !models.length){
    const fb = await fallback();
    if(fb) return fb;
    return body.only ? json(404, { error:"NOT_STORED" })
      : new Response(JSON.stringify({ error:"QUOTA: the free voice allowance is used up for today" }),
          { status: 429, headers:{ "Content-Type":"application/json", "X-Quota-Until": String(quotaUntil()) } });
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const limited = rateLimit(ip, "tts", 40, 800);
  if(limited) return json(429, { error: limited });

  // Streaming: the first words play while Google is still making the rest — one request,
  // same allowance as before. The whole clip is still saved, so the next play is instant.
  if(body.stream){
    const st = await ttsStream(env, ctx, voice, text, models, waits, kvKey);
    if(st) return st;
    if(!models.some(m => !(waits[m] > Date.now()))){ const fb = await fallback(); if(fb) return fb; }
  }
  const made = await ttsMake(env, voice, text, models.filter(m => !(waits[m] > Date.now())), waits);
  if(made.wav){
    if(env.PUSH && ctx && ctx.waitUntil) ctx.waitUntil(env.PUSH.put(kvKey, made.wav).catch(e => console.warn("tts kv:", e && e.message)));
    if(made.waitChanged && env.PUSH && ctx && ctx.waitUntil) ctx.waitUntil(saveWaits(env, waits));
    return wavResponse(made.wav, { "X-Model-Used": made.model });
  }
  const last = made.last;
  if(made.waitChanged && env.PUSH){ if(ctx && ctx.waitUntil) ctx.waitUntil(saveWaits(env, waits)); }
  const fb = await fallback();
  if(fb) return fb;
  const quota = /429|RESOURCE_EXHAUSTED|quota/i.test(last || "");
  return new Response(JSON.stringify({ error: (quota ? "QUOTA: " : "TTS_FAILED: ") + (last || "") }),
    { status: quota ? 429 : 502, headers:{ "Content-Type":"application/json", "X-Quota-Until": String(quotaUntil()) } });
}
// make one clip with the first model that still has allowance left
async function ttsMake(env, voice, text, models, waits){
  const prompt = "Read this aloud in standard Croatian, in a warm, natural, clear voice at a relaxed pace, like a friendly Croatian teacher:\n" + text;
  let last = null, waitChanged = false;
  for(const model of models){
    try{
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method:"POST",
        headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ contents:[{ parts:[{ text: prompt }] }],
          generationConfig:{ responseModalities:["AUDIO"],
            speechConfig:{ voiceConfig:{ prebuiltVoiceConfig:{ voiceName: voice } } } } })
      });
      if(!r.ok){
        const t = await r.text().catch(() => "");
        last = r.status + " " + t.slice(0, 300); console.warn("tts", model, last);
        const w = waitFromError(r.status, t, Date.now());
        if(w){ waits[model] = w; waitChanged = true; }
        continue;
      }
      const j = await r.json();
      const part = (((((j.candidates || [])[0] || {}).content || {}).parts) || []).find(p => p.inlineData && p.inlineData.data);
      if(!part){ last = "no audio"; continue; }
      const rate = +((/rate=(\d+)/.exec(part.inlineData.mimeType || "") || [])[1] || 24000);
      const bin = atob(part.inlineData.data), pcm = new Uint8Array(bin.length);
      for(let i = 0; i < bin.length; i++) pcm[i] = bin.charCodeAt(i);
      return { wav: wavFromPcm(pcm, rate), model, waitChanged };
    }catch(e){ last = String(e && e.message); }
  }
  return { last, waitChanged };
}

// Same as ttsMake, but passes the sound on piece by piece (raw 16-bit PCM) as Google makes it.
async function ttsStream(env, ctx, voice, text, models, waits, kvKey){
  const prompt = "Read this aloud in standard Croatian, in a warm, natural, clear voice at a relaxed pace, like a friendly Croatian teacher:\n" + text;
  let waitChanged = false;
  for(const model of models){
    let r;
    try{
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
        method:"POST",
        headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ contents:[{ parts:[{ text: prompt }] }],
          generationConfig:{ responseModalities:["AUDIO"],
            speechConfig:{ voiceConfig:{ prebuiltVoiceConfig:{ voiceName: voice } } } } })
      });
    }catch(e){ continue; }
    if(!r.ok || !r.body){
      const t = await r.text().catch(() => "");
      console.warn("tts stream", model, r.status, t.slice(0, 200));
      const w = waitFromError(r.status, t, Date.now());
      if(w){ waits[model] = w; waitChanged = true; }
      continue;
    }
    if(waitChanged && env.PUSH && ctx && ctx.waitUntil) ctx.waitUntil(saveWaits(env, waits));
    const { readable, writable } = new TransformStream();
    const out = writable.getWriter();
    let rate = 24000;
    const pump = (async () => {
      const reader = r.body.getReader(), dec = new TextDecoder();
      const parts = []; let buf = "", total = 0;
      const take = line => {
        if(!line.startsWith("data:")) return;
        let j; try{ j = JSON.parse(line.slice(5)); }catch(e){ return; }
        for(const p of ((((j.candidates || [])[0] || {}).content || {}).parts || [])){
          if(!p.inlineData || !p.inlineData.data) continue;
          const m = /rate=(\d+)/.exec(p.inlineData.mimeType || ""); if(m) rate = +m[1];
          const bin = atob(p.inlineData.data), pcm = new Uint8Array(bin.length);
          for(let i = 0; i < bin.length; i++) pcm[i] = bin.charCodeAt(i);
          parts.push(pcm); total += pcm.length;
          out.write(pcm).catch(() => {});
        }
      };
      try{
        for(;;){
          const { done, value } = await reader.read();
          if(done) break;
          buf += dec.decode(value, { stream: true });
          let i; while((i = buf.indexOf("\n")) >= 0){ take(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
        }
        take(buf.trim());
      }catch(e){ console.warn("tts stream read", e && e.message); }
      try{ await out.close(); }catch(e){}
      if(total > 2000 && env.PUSH){                      // keep the whole clip, so it's made only once
        const pcm = new Uint8Array(total); let o = 0; for(const p of parts){ pcm.set(p, o); o += p.length; }
        await env.PUSH.put(kvKey, wavFromPcm(pcm, rate)).catch(e => console.warn("tts kv:", e && e.message));
      }
    })();
    if(ctx && ctx.waitUntil) ctx.waitUntil(pump);
    return new Response(readable, { headers:{ "Content-Type":"audio/pcm", "X-Rate":"24000", "X-Model-Used": model, "Cache-Control":"no-store" } });
  }
  return null;
}

/* Sentences waiting for audio (Listen & write gets its next rounds ready this way).
   The hourly job makes a few at a time, early in the day right after the allowance resets. */
async function ttsQueueAdd(env, list, voice){
  const q = (await env.PUSH.get("tts:queue", "json")) || [];
  const have = new Set(q.map(x => x.v + "|" + x.t));
  let added = 0;
  for(const raw of list){
    const t = String(raw || "").replace(/\s+/g, " ").trim();
    if(!t || t.length > 300 || have.has(voice + "|" + t)) continue;
    if(await env.PUSH.get(await ttsKvKey(voice, t), "arrayBuffer")) continue;     // already made
    have.add(voice + "|" + t); q.push({ t, v: voice }); added++;
  }
  await env.PUSH.put("tts:queue", JSON.stringify(q.slice(-200)));
  return added;
}
async function ttsFill(env, t){
  const h = +new Intl.DateTimeFormat("en-US", { timeZone:"America/New_York", hour:"numeric", hourCycle:"h23" }).format(new Date(t));
  if(h < 3 || h > 10) return;                                // leave the rest of the day's allowance for live use
  const q = (await env.PUSH.get("tts:queue", "json")) || [];
  if(!q.length) return;
  const waits = await ttsWaits(env);
  let made = 0, changed = false;
  while(q.length && made < 2){
    const models = TTS_MODELS.filter(m => !(waits[m] > Date.now()));
    if(!models.length) break;
    const it = q[0], key = await ttsKvKey(it.v, it.t);
    if(await env.PUSH.get(key, "arrayBuffer")){ q.shift(); continue; }
    const r = await ttsMake(env, it.v, it.t, models, waits);
    if(r.waitChanged) changed = true;
    if(!r.wav) break;
    await env.PUSH.put(key, r.wav); q.shift(); made++;
  }
  await env.PUSH.put("tts:queue", JSON.stringify(q));
  if(changed) await saveWaits(env, waits);
}
function saveWaits(env, waits){
  const o = {}; TTS_MODELS.forEach(m => { if(waits[m] > Date.now()) o[m] = waits[m]; });
  return env.PUSH.put("tts:wait", JSON.stringify(o), { expirationTtl: 2 * 86400 }).catch(() => {});
}


/* ============================================================
   NOTIFICATIONS (Web Push)
   Needs a KV namespace bound as PUSH and an hourly Cron Trigger.
   The signing keys are made by the worker itself the first time
   and kept in KV — nothing secret to paste anywhere.
   ============================================================ */
// Public values — the same ones the app itself uses. Used only to check who's signed in.
const SUPABASE_URL = "https://pknwqovojwpopuohljoc.supabase.co";
const SUPABASE_KEY = "sb_publishable_-xDtrsRuva6dYG2RAU_2JQ_uv1S__Hr";

// The app's day runs on New York time and rolls over at 7:00 AM — same here.
const NY_TZ = "America/New_York", NY_RESET = 7;
const NOTIF_DEFAULTS = { streak:true, phrase:true, qq:true, cards:true, milestone:true, weekly:true };
const CASE_NAMES = { A:"accusative", G:"genitive", L:"locative", D:"dative", I:"instrumental", V:"vocative" };

const te = new TextEncoder();
const b64u = {
  enc(buf){ const b = new Uint8Array(buf); let s = ""; for(let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
            return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec(str){ str = String(str).replace(/-/g, "+").replace(/_/g, "/"); while(str.length % 4) str += "=";
            const s = atob(str), b = new Uint8Array(s.length); for(let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
};
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; a.forEach(x => { o.set(x, i); i += x.length; }); return o; };

function nyNow(t){
  const f = new Intl.DateTimeFormat("en-US", { timeZone: NY_TZ, hourCycle:"h23", weekday:"short",
    year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit" });
  const p = {}; f.formatToParts(new Date(t)).forEach(x => p[x.type] = x.value);
  const dt = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  const h = (+p.hour) % 24;
  if(h < NY_RESET) dt.setUTCDate(dt.getUTCDate() - 1);
  return { h, wd: ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(p.weekday), day: dt.toISOString().slice(0, 10) };
}
const dayIdx = k => Math.floor(Date.parse(k + "T00:00:00Z") / 864e5);
const dayKey = i => new Date(i * 864e5).toISOString().slice(0, 10);

/* ---- keys + encryption (RFC 8291 / 8188, aes128gcm) ---- */
async function vapidKeys(env){
  let v = await env.PUSH.get("vapid", "json");
  if(v && v.pub && v.jwk) return v;
  const kp = await crypto.subtle.generateKey({ name:"ECDSA", namedCurve:"P-256" }, true, ["sign", "verify"]);
  v = { pub: b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey)),
        jwk: await crypto.subtle.exportKey("jwk", kp.privateKey) };
  await env.PUSH.put("vapid", JSON.stringify(v));
  return v;
}
async function vapidHeader(endpoint, v, contact){
  const enc = o => b64u.enc(te.encode(JSON.stringify(o)));
  const unsigned = enc({ typ:"JWT", alg:"ES256" }) + "." +
    enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact });
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name:"ECDSA", namedCurve:"P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name:"ECDSA", hash:"SHA-256" }, key, te.encode(unsigned));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${v.pub}`;
}
async function hkdf(salt, ikm, info, bytes){
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name:"HKDF", hash:"SHA-256", salt, info }, k, bytes * 8));
}
async function encryptPush(sub, text){
  const uaPub = b64u.dec(sub.keys.p256dh), auth = b64u.dec(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name:"ECDH", namedCurve:"P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const ua = await crypto.subtle.importKey("raw", uaPub, { name:"ECDH", namedCurve:"P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name:"ECDH", public: ua }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name:"AES-GCM", iv: nonce }, key, cat(te.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, ct);
}
// Sends one notification. Returns the push service's status (201 = delivered; 404/410 = that device is gone).
async function sendPush(env, sub, msg, contact, ttl){
  try{
    const v = await vapidKeys(env);
    const r = await fetch(sub.endpoint, { method:"POST", body: await encryptPush(sub, JSON.stringify(msg)), headers:{
      "Authorization": await vapidHeader(sub.endpoint, v, contact || "mailto:notifications@example.com"),
      "Content-Encoding":"aes128gcm", "Content-Type":"application/octet-stream",
      "TTL": String(ttl || 3600), "Urgency":"normal" } });
    if(r.status >= 400) console.warn("push", r.status, await r.text().catch(() => ""));
    return r.status;
  }catch(e){ console.error("push failed:", e && e.message); return 0; }
}
async function sendAll(env, rec, msg, ttl){
  let changed = false;
  for(const s of (rec.subs || []).slice()){
    const st = await sendPush(env, s, msg, rec.site, ttl);
    if(st === 404 || st === 410){ rec.subs = rec.subs.filter(x => x.endpoint !== s.endpoint); changed = true; }
  }
  return changed;
}

/* ---- who's asking ---- */
async function pushUser(request){
  const auth = request.headers.get("authorization") || "";
  if(!/^Bearer \S+/.test(auth)) return null;
  const r = await fetch(SUPABASE_URL + "/auth/v1/user", { headers:{ apikey: SUPABASE_KEY, Authorization: auth } });
  if(!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u && u.id ? u : null;
}
const cleanPrefs = p => { const o = {}; Object.keys(NOTIF_DEFAULTS).forEach(k => o[k] = !(p && p[k] === false)); return o; };
const clip = (s, n) => String(s || "").slice(0, n);

async function handlePush(request, env, path){
  if(!env.PUSH) return json(503, { error:"NOKV" });
  if(path === "key") return json(200, { key: (await vapidKeys(env)).pub });
  if(request.method !== "POST") return json(405, { error:"Method not allowed" });
  if(!originOk(request, env)) return json(403, { error:"Forbidden" });
  const user = await pushUser(request);
  if(!user) return json(401, { error:"SIGNIN" });
  const text = await request.text();
  if(text.length > 120000) return json(413, { error:"Too large" });
  let body; try{ body = JSON.parse(text || "{}"); }catch(e){ return json(400, { error:"Bad JSON" }); }

  const id = "u:" + user.id;
  const rec = (await env.PUSH.get(id, "json")) || { subs: [] };
  rec.site = new URL(request.url).origin;
  if(body.prefs) rec.prefs = cleanPrefs(body.prefs);
  if(body.data && typeof body.data === "object") rec.data = body.data;
  const put = () => env.PUSH.put(id, JSON.stringify(rec));

  if(path === "subscribe"){
    const s = body.sub;
    if(!s || typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth)
      return json(400, { error:"Bad subscription" });
    rec.subs = (rec.subs || []).filter(x => x.endpoint !== s.endpoint);
    rec.subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, at: Date.now() });
    rec.subs = rec.subs.slice(-6);
    await put();
    const st = await sendPush(env, rec.subs[rec.subs.length - 1],
      { title:"Notifications are on ✓", body:"Bok! This is what reminders from Nauči hrvatski will look like.", url:"/?go=napredak", tag:"hello" }, rec.site, 600);
    return json(200, { ok:true, status: st });
  }
  if(path === "unsubscribe"){
    rec.subs = (rec.subs || []).filter(x => x.endpoint !== body.endpoint);
    await put(); return json(200, { ok:true });
  }
  if(path === "sync"){ rec.at = Date.now(); await put(); return json(200, { ok:true }); }
  if(path === "test"){
    if(!(rec.subs || []).length) return json(400, { error:"NOSUB" });
    const changed = await sendAll(env, rec, { title:"Test ✓", body:"Notifications from Nauči hrvatski are working.", url:"/?go=napredak", tag:"test" }, 600);
    if(changed) await put();
    return json(200, { ok:true, devices: (rec.subs || []).length });
  }
  if(path === "event"){
    if(!(rec.prefs || NOTIF_DEFAULTS).milestone) return json(200, { ok:true, skipped:true });
    const changed = await sendAll(env, rec, { title: clip(body.title, 80), body: clip(body.body, 180), url:"/?go=home", tag:"milestone" }, 86400);
    if(changed) await put();
    return json(200, { ok:true });
  }
  return json(404, { error:"Not found" });
}

/* ---- the hourly schedule (all times New York) ---- */
function plan(rec, now){
  const { h, wd, day } = now;
  const p = rec.prefs || NOTIF_DEFAULTS, d = rec.data || {};
  const done = (d.done || []).includes(day);
  const n = d.streak || 0;
  const out = [];
  if(p.streak && !done && (h === 14 || h === 20 || h === 22)){
    const keep = n > 0 ? `your ${n}-day streak` : "a new streak";
    out.push(h === 14 ? { title:"🔥 Today's word and verb are waiting", body:`Two quick sentences or 15 minutes in the app keep ${keep} going.`, url:"/?go=home", tag:"streak", ttl:7200 }
      : h === 20 ? { title:"⏰ Streak check", body:`Today's word and verb still aren't done. Two sentences, or 15 minutes in the app, saves ${keep}.`, url:"/?go=home", tag:"streak", ttl:7200 }
      : { title:"🚨 Last reminder today", body:`Do today's word and verb, or 15 minutes in the app, to keep ${keep}.`, url:"/?go=home", tag:"streak", ttl:7200 });
  }
  if(p.phrase && h === 9 && d.phr && d.phr[day]){
    const [hr, en] = d.phr[day];
    out.push({ title:"💬 Fraza dana: " + clip(hr, 70), body: clip(en, 120), url:"/?go=home", tag:"phrase", ttl:6 * 3600 });
  }
  if(p.qq && h === 17 && Array.isArray(d.qq) && d.qq.length){
    const q = d.qq[dayIdx(day) % d.qq.length];
    out.push({ title:"❓ Quick question", body: clip(q.q, 160) + (q.t === "mc" && Array.isArray(q.o) ? "\n" + q.o.map(x => clip(x, 40)).join(" · ").slice(0, 120) : ""),
               url:"/?qq=" + b64u.enc(te.encode(JSON.stringify(q))), tag:"qq", ttl:5 * 3600 });
  }
  if(p.cards && h === 19 && d.cards && d.cards.n > 0 && d.cards.lastDay !== day){
    out.push({ title:"🃏 Your flashcards are waiting", body:`${d.cards.n} words in your learning set. One round takes about two minutes.`, url:"/?go=kartice", tag:"cards", ttl:3 * 3600 });
  }
  if(p.weekly && wd === 0 && h === 18){
    const keys = Array.from({ length: 7 }, (_, i) => dayKey(dayIdx(day) - i));
    const act = d.act || {};
    const sum = f => keys.reduce((s, k) => s + ((act[k] || {})[f] || 0), 0);
    const days = keys.filter(k => (d.done || []).includes(k)).length;
    const fc = {};
    keys.forEach(k => Object.entries((act[k] || {}).fc || {}).forEach(([c, [r, t]]) => { fc[c] = fc[c] || [0, 0]; fc[c][0] += r; fc[c][1] += t; }));
    const weak = Object.entries(fc).filter(([, v]) => v[1] >= 5).map(([c, v]) => [c, Math.round(v[0] / v[1] * 100)]).sort((a, b) => a[1] - b[1])[0];
    out.push({ title:"📊 Your week in Croatian",
      body:`${days}/7 days done · ${sum("xp")} points · ${sum("q")} quizzes · ${sum("w")} new words.` +
           (weak ? ` Weakest case: ${CASE_NAMES[weak[0].replace(/^p/, "")] || weak[0]} (${weak[1]}%).` : "") + (n ? ` Streak: ${n} 🔥` : ""),
      url:"/?go=napredak", tag:"weekly", ttl:24 * 3600 });
  }
  return out;
}
async function runSchedule(env, t){
  const now = nyNow(t);
  let cursor;
  do{
    const page = await env.PUSH.list({ prefix:"u:", cursor });
    for(const k of page.keys){
      const rec = await env.PUSH.get(k.name, "json");
      if(!rec || !(rec.subs || []).length) continue;
      let changed = false;
      for(const m of plan(rec, now)){
        const { ttl, ...msg } = m;
        if(await sendAll(env, rec, msg, ttl)) changed = true;
      }
      if(changed) await env.PUSH.put(k.name, JSON.stringify(rec));
    }
    cursor = page.list_complete ? null : page.cursor;
  }while(cursor);
}


/* ============================================================
   Say it out loud — /api/speak
   Two separate listeners get the same recording:
   1. a speech recogniser (Whisper) that is NOT told what you were meant
      to say, so it can't be polite about it — it just writes what it hears;
   2. Gemini, which listens to how each word sounded and gives a tip.
   Recordings are never stored.
   ============================================================ */
const SPEAK_MAX_B64 = 900000;                       // about 20 seconds
async function handleSpeak(request, env, ctx){
  if(!originOk(request, env)) return json(403, { error: "Forbidden" });
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const limited = rateLimit(ip, "speak");
  if(limited) return json(429, { error: limited });
  let body; try{ body = await request.json(); }catch(e){ return json(400, { error:"Bad JSON" }); }
  const audio = typeof body.audio === "string" ? body.audio : "";
  const text = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if(!audio || !text) return json(400, { error:"Nothing to check" });
  if(audio.length > SPEAK_MAX_B64) return json(413, { error:"Too long" });
  const waits = await chatWaits(env);
  const before = JSON.stringify(cleanWaits(waits));
  const [heard, judge] = await Promise.all([
    speakHear(env, audio, waits).catch(e => { console.warn("hear:", e && e.message); return null; }),
    speakJudge(env, audio, text, waits).catch(e => { console.warn("judge:", e && e.message); return null; })
  ]);
  if(env.PUSH && ctx && ctx.waitUntil && JSON.stringify(cleanWaits(waits)) !== before)
    ctx.waitUntil(env.PUSH.put("chat:wait", JSON.stringify(cleanWaits(waits)), { expirationTtl: 2 * 86400 }).catch(() => {}));
  if(heard == null && !judge) return json(429, { error:"QUOTA: the free listeners are used up or busy right now" });
  return json(200, { heard, judge });
}
async function speakHear(env, audio, waits){
  if(env.GROQ_API_KEY){
    const bin = atob(audio), buf = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    for(const m of ["whisper-large-v3", "whisper-large-v3-turbo"]){
      if(waits["q:" + m] > Date.now()) continue;
      try{
        const fd = new FormData();
        fd.append("file", new Blob([buf], { type:"audio/wav" }), "a.wav");
        fd.append("model", m); fd.append("language", "hr"); fd.append("temperature", "0"); fd.append("response_format", "json");
        const r = await withTimeout(fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method:"POST", headers:{ "Authorization": "Bearer " + env.GROQ_API_KEY }, body: fd }), 12000);
        if(r.ok) return String((await r.json()).text || "").trim();
        const d = await r.text().catch(() => "");
        console.warn("whisper", m, r.status, d.slice(0, 200));
        const w = chatWaitUntil(r.status, d, r.headers.get("retry-after"), Date.now()); if(w) waits["q:" + m] = w;
      }catch(e){ console.warn("whisper", m, e && e.message); }
    }
  }
  if(env.AI){
    const o = await withTimeout(env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio, language: "hr" }), 15000);
    if(o && typeof o.text === "string") return o.text.trim();
  }
  return null;
}
async function speakJudge(env, audio, text, waits){
  if(!env.GEMINI_API_KEY) return null;
  const words = text.match(/[A-Za-zČčĆćŠšŽžĐđ]+/g) || [];
  const prompt = `You are a Croatian pronunciation coach. The learner (an English speaker) read this sentence aloud: "${text}"
Listen to the recording and judge how each word actually SOUNDED. Be honest: don't assume a word was said well because you know what it should be. Be fair too: a foreign accent is fine if a Croatian would understand easily.
Rules:
- s: 2 = clear, 1 = understandable but a sound or the stress is off, 0 = wrong word, missing, or hard to understand.
- č and ć (and dž and đ) count as the same sound: many Croatians don't separate them.
- Background noise, speed and voice quality are never mistakes.
- tip: only when s is 1 or 0. One short plain-English sentence saying what you heard and how to fix it, using an English sound to compare. Otherwise "".
- overall: one short, honest, friendly sentence in English about the most useful thing to work on, or what went well.
The words, in order: ${JSON.stringify(words)}
Return ONLY JSON: {"words":[{"w":"<word>","s":2,"tip":""}],"overall":"<sentence>"} with exactly ${words.length} entries in the same order.`;
  for(const m of MODEL_CHAIN){
    if(waits["g:" + m] > Date.now()) continue;
    for(const think of NO_THINKING.has(m) ? [false] : [true, false]){
      const gc = { maxOutputTokens: 2048, responseMimeType: "application/json" };
      if(think) gc.thinkingConfig = /^gemini-3/.test(m) ? { thinkingLevel: "minimal" } : { thinkingBudget: 0 };
      let r;
      try{
        r = await withTimeout(fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
          method:"POST", headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
          body: JSON.stringify({ contents:[{ role:"user", parts:[{ inlineData:{ mimeType:"audio/wav", data: audio } }, { text: prompt }] }], generationConfig: gc }) }), 15000);
      }catch(e){ console.warn("judge", m, e && e.message); break; }
      if(r.status === 400 && think) continue;                // this model doesn't take the thinking setting
      if(!r.ok){
        const d = await r.text().catch(() => "");
        console.warn("judge", m, r.status, d.slice(0, 200));
        const w = r.status === 400 ? 0 : chatWaitUntil(r.status, d, r.headers.get("retry-after"), Date.now()); if(w) waits["g:" + m] = w;
        break;
      }
      try{
        const j = await r.json();
        const t = (((((j.candidates || [])[0] || {}).content || {}).parts) || []).map(p => p.text || "").join("");
        const o = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
        if(Array.isArray(o.words) && o.words.length === words.length)
          return { words: o.words.map((x, i) => ({ w: words[i], s: [0, 1, 2].includes(+x.s) ? +x.s : 1, tip: String(x.tip || "").slice(0, 220) })), overall: String(o.overall || "").slice(0, 260) };
      }catch(e){}
      break;
    }
  }
  return null;
}

/* ============================================================
   Translate box — Google Translate's free endpoint (the one its own
   web page uses). Every answer is kept for 90 days, so a word you've
   looked up before never asks Google again. If Google says no, the
   app falls back to its AI and says so.
   ============================================================ */
async function handleTranslate(request, env, ctx){
  if(!originOk(request, env)) return json(403, { error: "Forbidden" });
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const limited = rateLimit(ip, "tr", 60, 2000);
  if(limited) return json(429, { error: limited });
  let body; try{ body = await request.json(); }catch(e){ return json(400, { error:"Bad JSON" }); }
  const text = String(body.text || "").trim().slice(0, 1500);
  const from = body.from === "hr" ? "hr" : body.from === "en" ? "en" : "auto";
  const to = body.to === "en" ? "en" : "hr";
  if(!text) return json(400, { error:"No text" });
  const key = "tr:" + hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(from + ">" + to + ":" + text.toLowerCase())));
  if(env.PUSH){
    const hit = await env.PUSH.get(key, "json").catch(() => null);
    if(hit && hit.text) return json(200, Object.assign(hit, { cached: true }));
  }
  // Google gets a 2.5 second head start. If it hasn't answered by then (or says no),
  // the quickest free AI starts too, and whichever answers first wins.
  const google = trGoogle(text, from, to);
  const late = new Promise(ok => setTimeout(() => ok(null), 2500));
  let res = await Promise.race([google, late]);
  if(!res && env.DEEPL_API_KEY) res = await trDeepL(env, text, from, to);     // a real translator beats the AI
  if(!res){
    const ai = trAI(env, text, from, to);
    res = await firstGood([google, ai]);
  }
  if(!res) return json(502, { error:"Nobody answered" });
  if(res.via !== "ai" && env.PUSH && ctx && ctx.waitUntil) ctx.waitUntil(env.PUSH.put(key, JSON.stringify(res), { expirationTtl: 90 * 86400 }).catch(() => {}));
  return json(200, res);
}
// the first promise that gives a real answer; null when none does
function firstGood(ps){
  return new Promise(ok => { let left = ps.length; ps.forEach(p => p.then(v => { if(v) ok(v); else if(!--left) ok(null); }, () => { if(!--left) ok(null); })); });
}
// two Google addresses: if the first says no or is slow, the second is asked as well
async function trGoogle(text, from, to){
  const q = "&sl=" + from + "&tl=" + to + "&q=" + encodeURIComponent(text);
  const get = async u => { const r = await withTimeout(fetch(u, { headers:{ "User-Agent":"Mozilla/5.0" } }), 6000);
    if(!r.ok){ console.warn("translate google", new URL(u).hostname, r.status); throw new Error("status " + r.status); } return r.json(); };
  const one = get("https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&dt=bd&dj=1" + q).then(j => {
    const out = (j.sentences || []).map(x => x.trans || "").join("").trim();
    // other meanings for a single word (Google's dictionary box), e.g. noun: kava, kafa
    const alts = (j.dict || []).slice(0, 3).map(d => ({ pos: d.pos || "", terms: (d.terms || []).slice(0, 5) })).filter(d => d.terms.length);
    return out ? { text: out, from: j.src || from, to, alts, via: "google" } : null;
  }).catch(() => null);
  const quick = await Promise.race([one, new Promise(ok => setTimeout(() => ok(null), 1100))]);
  if(quick) return quick;
  const two = get("https://clients5.google.com/translate_a/t?client=dict-chrome-ex" + q).then(j => {
    const x = Array.isArray(j) ? j[0] : null, out = String(Array.isArray(x) ? x[0] : x || "").trim();
    return out ? { text: out, from, to, alts: [], via: "google" } : null;
  }).catch(() => null);
  return firstGood([one, two]);
}
// DeepL's official free plan (needs the DEEPL_API_KEY secret in Cloudflare)
async function trDeepL(env, text, from, to){
  try{
    const key = env.DEEPL_API_KEY.trim(), b = { text: [text], target_lang: to === "en" ? "EN-US" : "HR" };
    if(from !== "auto") b.source_lang = from.toUpperCase();
    const r = await withTimeout(fetch(`https://${/:fx$/.test(key) ? "api-free" : "api"}.deepl.com/v2/translate`, {
      method:"POST", headers:{ "Content-Type":"application/json", "Authorization": "DeepL-Auth-Key " + key }, body: JSON.stringify(b) }), 5000);
    if(!r.ok){ console.warn("deepl", r.status); return null; }
    const out = String((((await r.json()).translations || [])[0] || {}).text || "").trim();
    return out ? { text: out, from, to, alts: [], via: "deepl" } : null;
  }catch(e){ console.warn("deepl", e && e.message); return null; }
}
async function trAI(env, text, from, to){
  const system = "You translate between English and Croatian. Use standard everyday spoken Croatian (ijekavian, Croatian words, never Serbian) with perfect č ć š ž đ. Translate meaning and tone, not word by word. Reply with ONLY the translation.";
  const ask = (from === "hr" || to === "en" ? "Croatian to English:\n" : "English to Croatian:\n") + text;
  const contents = [{ role:"user", parts:[{ text: ask }] }];
  const waits = await chatWaits(env);
  const clean = t => { t = String(t || "").trim().replace(/^["“„]|["”]$/g, "").trim(); return t ? { text: t, from, to, alts: [], via: "ai" } : null; };
  const routes = [];
  if(env.GROQ_API_KEY) routes.push({ kind:"groq", m: GROQ_CHAIN[0], id:"q:" + GROQ_CHAIN[0] });
  if(env.GEMINI_API_KEY) ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite"].forEach(m => routes.push({ kind:"gemini", m, id:"g:" + m }));
  if(env.AI) routes.push({ kind:"cf", m: CF_CHAIN[0], id:"c:" + CF_CHAIN[0] });
  for(const r of routes){
    if(waits[r.id] > Date.now()) continue;
    try{
      if(r.kind !== "gemini"){
        const o = await withTimeout(askOther(env, r, system, contents, 1500, 0.2), 6000);
        const c = clean(o.text); if(c) return c;
        const w = chatWaitUntil(o.status, o.detail, o.retryAfter, Date.now()); if(w) waits[r.id] = w;
        continue;
      }
      const res = await withTimeout(fetch(`https://generativelanguage.googleapis.com/v1beta/models/${r.m}:generateContent`, {
        method:"POST", headers:{ "Content-Type":"application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ system_instruction:{ parts:[{ text: system }] }, contents, generationConfig:{ maxOutputTokens: 1500 } }) }), 6000);
      if(!res.ok){ const d = await res.text().catch(() => ""); const w = chatWaitUntil(res.status, d, res.headers.get("retry-after"), Date.now()); if(w) waits[r.id] = w; continue; }
      const j = await res.json();
      const c = clean((((((j.candidates || [])[0] || {}).content || {}).parts) || []).map(p => p.text || "").join("")); if(c) return c;
    }catch(e){ console.warn("translate ai", r.id, e && e.message); }
  }
  return null;
}

/* ============================================================
   Entry point. Anything that isn't /api/chat is served as a
   static file straight from the site.
   ============================================================ */
export default {
  async fetch(request, env, ctx){
    const url = new URL(request.url);

    if(url.pathname === "/api/tts"){
      if(request.method === "OPTIONS") return new Response(null, { status: 204 });
      try{ return await handleTts(request, env, ctx); }
      catch(e){ console.error("tts route:", e && e.message); return json(500, { error:"TTS error" }); }
    }

    if(url.pathname === "/api/speak"){
      if(request.method === "OPTIONS") return new Response(null, { status: 204 });
      if(request.method !== "POST") return json(405, { error: "Method not allowed" });
      try{ return await handleSpeak(request, env, ctx); }
      catch(e){ console.error("speak route:", e && e.message); return json(500, { error:"Speak error" }); }
    }

    if(url.pathname === "/api/translate"){
      if(request.method === "OPTIONS") return new Response(null, { status: 204 });
      if(request.method !== "POST") return json(405, { error: "Method not allowed" });
      try{ return await handleTranslate(request, env, ctx); }
      catch(e){ console.error("translate route:", e && e.message); return json(500, { error:"Translate error" }); }
    }

    if(url.pathname === "/api/chat"){
      if(request.method === "POST")    return handlePost(request, env, ctx);
      if(request.method === "GET")     return handleGet(request, env);
      if(request.method === "OPTIONS") return new Response(null, { status: 204 });
      return json(405, { error: "Method not allowed" });
    }

    if(url.pathname.startsWith("/api/push/")){
      if(request.method === "OPTIONS") return new Response(null, { status: 204 });
      try{ return await handlePush(request, env, url.pathname.slice(10)); }
      catch(e){ console.error("push route:", e && e.message); return json(500, { error:"Push error" }); }
    }

    if(env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },

  // Runs every hour (Cron Trigger "0 * * * *") and sends whatever reminders are due.
  async scheduled(event, env, ctx){
    if(env.PUSH) ctx.waitUntil(runSchedule(env, event.scheduledTime || Date.now()));
    if(env.PUSH && env.GEMINI_API_KEY) ctx.waitUntil(ttsFill(env, event.scheduledTime || Date.now()).catch(e => console.warn("tts fill:", e && e.message)));
  }
};
