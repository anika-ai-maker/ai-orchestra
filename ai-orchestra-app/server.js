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

const server=http.createServer(async(req,res)=>{
  try {
  const url=new URL(req.url,'http://localhost');
  if(req.method==='GET' && url.pathname==='/api/health') return json(res,200,{ok:true,database:'connected'});
  if(req.method==='POST' && ['/api/chat','/api/assistant'].includes(url.pathname)) {
    if(!validOrigin(req)) return json(res,403,{error:'Request origin could not be verified.'});
    const user=currentUser(req); if(!user) return json(res,401,{error:'Please sign in again.'});
    let body; try { body=await readJson(req); } catch(e) { return json(res,400,{error:e.message}); }
    const now=Date.now(), recent=(aiRequestTimes.get(user.id)||[]).filter(t=>now-t<60_000);
    if(recent.length>=12) return json(res,429,{error:'You have reached the short-term AI usage limit. Please wait a minute and try again.'});
    recent.push(now); aiRequestTimes.set(user.id,recent);
    const apiKey=process.env.GEMINI_API_KEY;
    if(!apiKey) return json(res,503,{error:'Gemini is not connected yet. Add GEMINI_API_KEY to the app environment to enable live AI responses. Your message has not been sent.'});
    const messages=Array.isArray(body.messages)?body.messages.slice(-12):[];
    const prompt=String(body.message||'').trim();
    if(!prompt || prompt.length>8000) return json(res,400,{error:'Enter a message under 8,000 characters.'});
    const contents=messages.filter(m=>m && ['user','model'].includes(m.role) && typeof m.text==='string').map(m=>({role:m.role,parts:[{text:m.text.slice(0,8000)}]}));
    if(!contents.length || contents[contents.length-1].role!=='user' || contents[contents.length-1].parts[0].text!==prompt) contents.push({role:'user',parts:[{text:prompt}]});
    try {
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key='+encodeURIComponent(apiKey),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({systemInstruction:{parts:[{text:'You are AI Orchestra, a helpful, clear and safe personal AI assistant. Be honest about uncertainty. Do not claim to perform actions you cannot perform.'}]},contents,generationConfig:{temperature:0.7,maxOutputTokens:1800}}),signal:AbortSignal.timeout(45000)});
      const data=await response.json();
      if(!response.ok) { console.error('Gemini API error:',response.status,data?.error?.message||''); return json(res,response.status===429?429:502,{error:response.status===429?'The AI provider is busy. Please try again shortly.':'The AI provider could not complete this request. Check the API key and provider settings.'}); }
      const answer=(data.candidates||[]).flatMap(c=>c.content?.parts||[]).map(p=>p.text||'').join('').trim();
      if(!answer) return json(res,502,{error:'The AI provider returned an empty response. Please try again.'});
      return json(res,200,{answer,provider:'Google Gemini'});
    } catch(e) { console.error('Gemini request failed:',e.message); return json(res,502,{error:'Could not reach the AI provider. Check your internet connection and try again.'}); }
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
