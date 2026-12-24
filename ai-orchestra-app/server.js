'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_DIR = process.env.AI_ORCHESTRA_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DB_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DB_DIR, 'ai-orchestra.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`);

const MIME = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png', '.jpg':'image/jpeg', '.ico':'image/x-icon' };
const attempts = new Map();
const aiRequestTimes = new Map();
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_NAME = 'ai_orchestra_session';

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'strict-origin-when-cross-origin', ...headers });
  res.end(body);
}
function json(res, status, data, headers = {}) { send(res, status, JSON.stringify(data), { 'Content-Type':'application/json; charset=utf-8', ...headers }); }
function parseCookies(header='') { return Object.fromEntries(header.split(';').map(v=>v.trim()).filter(Boolean).map(v=>{const i=v.indexOf('=');return [v.slice(0,i),decodeURIComponent(v.slice(i+1))];})); }
function cookie(value, maxAge) { return `${COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${IS_PRODUCTION?'; Secure':''}`; }
function tokenHash(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function passwordHash(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
function safeEqual(a,b) { const aa=Buffer.from(a,'hex'), bb=Buffer.from(b,'hex'); return aa.length===bb.length && crypto.timingSafeEqual(aa,bb); }
function clientIp(req) { return req.socket.remoteAddress || 'unknown'; }
function rateLimited(req) {
  const key=clientIp(req), now=Date.now(), old=attempts.get(key)||[];
  const recent=old.filter(t=>now-t<15*60*1000); recent.push(now); attempts.set(key,recent);
  return recent.length>30;
}
async function readJson(req) {
  let raw='';
  for await (const chunk of req) { raw+=chunk; if(raw.length>12_000) throw new Error('Request too large.'); }
  try { return JSON.parse(raw || '{}'); } catch { throw new Error('Please submit valid form details.'); }
}
function currentUser(req) {
  const token=parseCookies(req.headers.cookie)[COOKIE_NAME];
  if(!token) return null;
  const row=db.prepare(`SELECT users.id, users.name, users.email FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at>?`).get(tokenHash(token),Date.now());
  return row || null;
}
function createSession(userId) {
  const token=crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(tokenHash(token),userId,Date.now()+SESSION_MS);
  return token;
}
function validOrigin(req) {
  const origin=req.headers.origin;
  if(!origin) return true;
  try { return new URL(origin).host===req.headers.host; } catch { return false; }
}


function localAssistantReply(prompt, history = []) {
  const text = String(prompt || '').trim();
  const q = text.toLowerCase();
  const previous = Array.isArray(history) ? history.filter(m => m && typeof m.text === 'string').slice(-4) : [];
  const context = previous.length ? '\n\nI can also use the recent messages shown in this chat, but this built-in mode does not run a large language model.' : '';
  if (/^(hi|hello|hey|good morning|good evening)[!. ]*$/i.test(text)) {
    return 'Hello! Welcome to AI Orchestra. I can guide you with study planning, programming concepts, project planning, interview preparation, and writing workflows. What are you working on today?' + context;
  }
  if (/\b(study|exam|revise|revision|learn|understand|notes|flashcards|timetable)\b/.test(q)) {
    return 'Let’s make this manageable.\n\n1. Write down the exact topic or syllabus section.\n2. Split it into small concepts and study one at a time.\n3. After each concept, explain it in your own words and check your notes.\n4. Practise a few questions, then review only the mistakes.\n5. Finish with a short summary of key definitions and formulas.\n\nIf you share the subject and topic, I can help organise a focused plan.' + context;
  }
  if (/\b(debug|error|bug|not working|exception|stack trace|code|program|javascript|python|java|react|node|sql)\b/.test(q)) {
    return 'I can help you troubleshoot this.\n\nPlease include: (1) the relevant code, (2) the exact error message, (3) what you expected to happen, and (4) what happened instead. Remove passwords, API keys, tokens, and personal data before sharing.\n\nA good first check is to reproduce the issue, read the first useful error in the console or server logs, and test one change at a time.' + context;
  }
  if (/\b(project|final year|prototype|architecture|database|frontend|backend|api|deployment|render)\b/.test(q)) {
    return 'A practical project workflow is:\n\n1. Define the user problem and the smallest working feature.\n2. Sketch the screens and the data each screen needs.\n3. Build and test the backend endpoint first.\n4. Connect the frontend and handle loading, empty, and error states.\n5. Test signup/login, refreshes, and deployment—not just the happy path.\n6. Document what is implemented versus what is still a planned feature.\n\nShare the feature or error you are working on and I can help break it into concrete steps.' + context;
  }
  if (/\b(interview|placement|resume|aptitude|career|job|hr round)\b/.test(q)) {
    return 'For placement preparation, use this sequence:\n\n1. Prepare a 60–90 second introduction based only on work you can explain.\n2. Revise core concepts relevant to the role.\n3. Practise explaining one project: problem, your contribution, stack, flow, challenges, and limitations.\n4. Solve a small set of role-relevant coding or aptitude questions.\n5. Prepare concise examples of teamwork, learning, and problem-solving.\n\nTell me the role and topic, and I can help structure your preparation.' + context;
  }
  if (/\b(research|paper| ieee|citation|source|presentation|slides|write|draft|grammar)\b/.test(q)) {
    return 'Here is a reliable starting workflow:\n\n1. Define the question and the intended audience.\n2. Create a short outline before drafting.\n3. Support factual claims with primary or trustworthy sources.\n4. Separate your own analysis from sourced information.\n5. Check citations, originality, and formatting before submitting.\n\nShare your topic or draft and I can help organise the next steps.' + context;
  }
  return 'Thanks for your message. AI Orchestra is currently running in built-in guide mode, so it can provide structured workflows for study, coding, projects, placements, and writing, but it is not connected to a generative AI model and cannot answer every open-ended question.\n\nTell me which of those areas your request belongs to, or add a little more detail so I can point you to a useful next step.' + context;
}

const server=http.createServer(async(req,res)=>{
  try {
  const url=new URL(req.url,'http://localhost');
  if(req.method==='GET' && url.pathname==='/api/health') return json(res,200,{ok:true,database:'connected'});
  if(req.method==='POST' && ['/api/chat','/api/assistant'].includes(url.pathname)) {
    if(!validOrigin(req)) return json(res,403,{error:'Request origin could not be verified.'});
    const user=currentUser(req); if(!user) return json(res,401,{error:'Please sign in again.'});
    let body; try { body=await readJson(req); } catch(e) { return json(res,400,{error:e.message}); }
    const prompt=String(body.message||'').trim();
    if(!prompt || prompt.length>8000) return json(res,400,{error:'Enter a message under 8,000 characters.'});
    const now=Date.now(), recent=(aiRequestTimes.get(user.id)||[]).filter(t=>now-t<60_000);
    if(recent.length>=30) return json(res,429,{error:'You have reached the short-term usage limit. Please wait a minute and try again.'});
    recent.push(now); aiRequestTimes.set(user.id,recent);
    const messages=Array.isArray(body.messages)?body.messages.slice(-12):[];
    if (url.pathname === '/api/chat') {
      const apiKey=process.env.GEMINI_API_KEY;
      if (!apiKey) return json(res,503,{error:'Gemini is not configured yet. Add GEMINI_API_KEY to the AI Orchestra web service environment and redeploy.'});
      const contents=[];
      for (const item of messages) {
        if (!item || !['user','model'].includes(item.role) || typeof item.text!=='string') continue;
        const text=item.text.trim().slice(0,8000);
        if (!text) continue;
        contents.push({role:item.role,parts:[{text}]});
      }
      const last=contents[contents.length-1];
      if (!last || last.role!=='user' || last.parts[0].text!==prompt) {
        contents.push({role:'user',parts:[{text:prompt}]});
      }
      while (contents.length>12) contents.shift();
      try {
        const model=process.env.GEMINI_MODEL || 'gemini-2.5-flash';
        const endpoint='https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent';
        const aiResponse=await fetch(endpoint+'?key='+encodeURIComponent(apiKey),{
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({
            systemInstruction:{parts:[{text:'You are the AI assistant inside AI Orchestra. Be helpful, accurate, clear and friendly. Explain concepts at the level the user requests, answer follow-up questions using conversation context, and use concise formatting when appropriate. If uncertain, say so. Never claim to have performed actions you have not performed.'}]},
            contents,
            generationConfig:{temperature:0.7,maxOutputTokens:2048}
          }),
          signal:AbortSignal.timeout(45000)
        });
        const result=await aiResponse.json().catch(()=>({}));
        if (!aiResponse.ok) {
          console.error('Gemini API error:',aiResponse.status,JSON.stringify(result).slice(0,1200));
          const message=result.error && result.error.message ? result.error.message : 'The AI provider could not complete the request.';
          return json(res,502,{error:'Gemini error: '+message});
        }
        const answer=(result.candidates?.[0]?.content?.parts||[]).map(part=>part.text||'').join('').trim();
        if (!answer) return json(res,502,{error:'Gemini returned an empty response. Please try again.'});
        return json(res,200,{answer,provider:'Gemini',mode:'live'});
      } catch(error) {
        console.error('Gemini request failed:',error.name,error.message);
        return json(res,502,{error:error.name==='TimeoutError'?'Gemini took too long to respond. Please try again.':'Could not reach Gemini. Check the service connection and try again.'});
      }
    }
    return json(res,200,{answer:localAssistantReply(prompt,messages),provider:'AI Orchestra built-in guide',mode:'local'});
  }
  if(req.method==='GET' && url.pathname==='/api/me') {
    const user=currentUser(req); return user ? json(res,200,{user}) : json(res,401,{error:'Not signed in.'});
  }
  if(req.method==='POST' && ['/api/signup','/api/login','/api/logout'].includes(url.pathname)) {
    if(!validOrigin(req)) return json(res,403,{error:'Request origin could not be verified.'});
    if(rateLimited(req)) return json(res,429,{error:'Too many attempts. Please wait 15 minutes and try again.'});
    if(url.pathname==='/api/logout') {
      const token=parseCookies(req.headers.cookie)[COOKIE_NAME];
      if(token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(token));
      return json(res,200,{ok:true},{'Set-Cookie':cookie('',0)});
    }
    let body; try { body=await readJson(req); } catch(e) { return json(res,400,{error:e.message}); }
    const email=String(body.email||'').trim().toLowerCase();
    const password=String(body.password||'');
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length>254) return json(res,400,{error:'Enter a valid email address.'});
    if(password.length<10 || password.length>200) return json(res,400,{error:'Password must be between 10 and 200 characters.'});
    if(url.pathname==='/api/signup') {
      const name=String(body.name||'').trim();
      if(name.length<2 || name.length>60) return json(res,400,{error:'Name must be between 2 and 60 characters.'});
      const salt=crypto.randomBytes(16).toString('hex');
      const hash=passwordHash(password,salt);
      try {
        const result=db.prepare('INSERT INTO users(name,email,password_hash,password_salt) VALUES(?,?,?,?)').run(name,email,hash,salt);
        const session=createSession(Number(result.lastInsertRowid));
        return json(res,201,{ok:true},{'Set-Cookie':cookie(session,SESSION_MS/1000)});
      } catch(e) {
        if(String(e.message).includes('UNIQUE')) return json(res,409,{error:'An account with this email already exists. Please log in.'});
        console.error(e); return json(res,500,{error:'Could not create your account. Please try again.'});
      }
    }
    const user=db.prepare('SELECT id,name,email,password_hash,password_salt FROM users WHERE email=?').get(email);
    if(!user || !safeEqual(passwordHash(password,user.password_salt),user.password_hash)) return json(res,401,{error:'Email or password is incorrect.'});
    const session=createSession(user.id);
    return json(res,200,{ok:true},{'Set-Cookie':cookie(session,SESSION_MS/1000)});
  }
  if(req.method==='GET' && url.pathname==='/dashboard') {
    if(!currentUser(req)) { res.writeHead(302,{Location:'/'}); return res.end(); }
    return serveFile(res,path.join(PUBLIC_DIR,'dashboard.html'));
  }
  if(req.method==='GET' && (url.pathname==='/' || url.pathname==='/index.html')) return serveFile(res,path.join(PUBLIC_DIR,'index.html'));
  if(req.method==='GET' && url.pathname.startsWith('/public/')) return send(res,404,'Not found');
  if(req.method==='GET') {
    const requested=path.resolve(PUBLIC_DIR,'.'+decodeURIComponent(url.pathname));
    if(!requested.startsWith(PUBLIC_DIR+path.sep)) return send(res,403,'Forbidden');
    return serveFile(res,requested);
  }
  return send(res,404,'Not found');
  } catch(error) {
    console.error('Unhandled request error:', error);
    if(!res.headersSent) {
      if(new URL(req.url,'http://localhost').pathname.startsWith('/api/')) return json(res,500,{error:'The server encountered an unexpected error. Please try again.'});
      return send(res,500,'The server encountered an unexpected error.');
    }
    res.end();
  }
});
function serveFile(res,file) {
  fs.readFile(file,(err,data)=>{
    if(err) return send(res,404,'Not found');
    send(res,200,data,{'Content-Type':MIME[path.extname(file)]||'application/octet-stream'});
  });
}
// Remove expired sessions on startup and periodically.
db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
setInterval(()=>db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()),60*60*1000).unref();
server.listen(PORT,HOST,()=>console.log(`AI Orchestra is running at http://${HOST}:${PORT}`));
