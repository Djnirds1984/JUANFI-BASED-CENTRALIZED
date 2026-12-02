import { Router, Request, Response } from 'express';
import { getDb } from '../database';
import {
  initSession,
  restoreSession,
  bindSession,
  updateSessionState,
  isValidToken,
} from '../services/deviceSessions';

const router = Router();

// ---------------------------------------------------------------------------
// Basic in-memory rate limiter (these endpoints are reachable pre-login)
// ---------------------------------------------------------------------------
const WINDOW_MS = 60_000;
const MAX_HITS = 120;
const hits = new Map<string, { count: number; resetAt: number }>();

function rateLimited(req: Request, res: Response, next: () => void): void {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();

  if (hits.size > 2000) {
    for (const [key, entry] of hits) {
      if (entry.resetAt < now) hits.delete(key);
    }
  }

  const entry = hits.get(ip);
  if (!entry || entry.resetAt < now) {
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    next();
    return;
  }

  entry.count += 1;
  if (entry.count > MAX_HITS) {
    res.status(429).json({ error: 'Too many requests' });
    return;
  }
  next();
}

router.use(rateLimited);

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const normalizeBodyMac = (raw: any): string => String(raw || '').trim().toLowerCase().replace(/-/g, ':');

// ---------------------------------------------------------------------------
// Token frame — hidden iframe served from the panel's own origin.
//
// The portal pages (login.html / status.html) are hosted on the MikroTik at
// different IPs per SSID. A cookie set on SSID-A's portal IP is NOT available
// on SSID-B's portal IP. By embedding a hidden iframe that points back to the
// panel (constant IP), the iframe runs in a first-party context for the panel
// and can read/write cookies on the panel's domain. The parent page and the
// iframe communicate via postMessage.
// ---------------------------------------------------------------------------
router.get('/token-frame', (_req: Request, res: Response) => {
  res.type('html').send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>JuanFi Session</title></head>
<body>
<script>
(function(){
  var COOKIE_NAME='juanfi_sid';
  var TOKEN_RE=/^[a-f0-9]{48}$/;
  var TOKEN_DAYS=365;

  function getCookie(n){
    var eq=n+'=';var ca=document.cookie.split(';');
    for(var i=0;i<ca.length;i++){
      var c=ca[i];while(c.charAt(0)==' ')c=c.substring(1,c.length);
      if(c.indexOf(eq)===0)return c.substring(eq.length,c.length);
    }
    return null;
  }
  function setCookie(n,v,d){
    var e='';if(d){var t=new Date();t.setTime(t.getTime()+d*24*60*60*1000);e='; expires='+t.toUTCString();}
    document.cookie=n+'='+(v||'')+e+'; path=/; SameSite=Lax';
  }
  // One token per device: this cookie IS the device identity. It is renewed on
  // every visit (a year at a time) and never replaced by a second token.
  function readToken(){
    var t=getCookie(COOKIE_NAME);
    if(!t||!TOKEN_RE.test(t)){
      try{t=window.localStorage.getItem(COOKIE_NAME);}catch(e){}
    }
    return t&&TOKEN_RE.test(t)?t:null;
  }
  function saveToken(t){
    if(!t||!TOKEN_RE.test(t))return;
    setCookie(COOKIE_NAME,t,TOKEN_DAYS);
    try{window.localStorage.setItem(COOKIE_NAME,t);}catch(e){}
  }

  window.addEventListener('message',function(e){
    var d=e.data||{};
    if(!e.source)return;
    if(d.type==='get-token'){
      var tok=readToken();
      if(tok){
        setCookie(COOKIE_NAME,tok,TOKEN_DAYS);
        e.source.postMessage({type:'token',token:tok},'*');
      }else if(d.mac){
        var X=new XMLHttpRequest();
        X.open('POST','/api/session/init',true);
        X.setRequestHeader('Content-Type','application/json');
        X.onload=function(){
          try{
            var r=JSON.parse(X.responseText);
            if(r&&r.token){saveToken(r.token);e.source.postMessage({type:'token',token:r.token},'*');}
          }catch(ex){}
        };
        X.send(JSON.stringify({token:'',mac:d.mac,ip:d.ip||'',server:d.server||'',routerId:d.routerId||''}));
      }
    }else if(d.type==='set-token'){
      saveToken(d.token);
    }
  });
  if(window.parent!==window)window.parent.postMessage({type:'token-frame-ready'},'*');
})();
</script>
</body></html>`);
});

// POST /api/session/init - first visit: issue (or reuse) the permanent token
// The browser's own token is passed along whenever it has one, so a device that
// merely changed MAC (randomized MAC, another SSID) keeps its single token.
router.post('/init', (req: Request, res: Response) => {
  try {
    const mac = normalizeBodyMac(req.body?.mac);
    if (!MAC_RE.test(mac)) {
      res.status(400).json({ error: 'Valid mac is required' });
      return;
    }

    const result = initSession({
      mac,
      token: req.body?.token,
      ip: req.body?.ip,
      server: req.body?.server,
      routerId: parseInt(req.body?.routerId || '1', 10) || 1,
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/session/restore - roam: token + new MAC -> credentials + remaining
// Pure token+MAC design: the device carries the token, the server compares it
// against the stored token+MAC binding. Same token on a new MAC = same owner
// roaming -> rebind and restore the remaining time. No passwords, no prompts.
router.post('/restore', async (req: Request, res: Response) => {
  try {
    const token = req.body?.token;
    const mac = normalizeBodyMac(req.body?.mac);

    if (!isValidToken(token)) {
      res.status(400).json({ error: 'Valid token is required' });
      return;
    }
    if (!MAC_RE.test(mac)) {
      res.status(400).json({ error: 'Valid mac is required' });
      return;
    }

    const result = await restoreSession({
      token,
      mac,
      ip: req.body?.ip,
      server: req.body?.server,
      routerId: parseInt(req.body?.routerId || '1', 10) || 1,
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/session/bind - after a successful login: token <-> MAC + username
router.post('/bind', (req: Request, res: Response) => {
  try {
    const mac = normalizeBodyMac(req.body?.mac);
    const username = String(req.body?.username || '').trim();

    if (!MAC_RE.test(mac)) {
      res.status(400).json({ error: 'Valid mac is required' });
      return;
    }
    if (!username) {
      res.status(400).json({ error: 'username is required' });
      return;
    }
    if (req.body?.token && !isValidToken(req.body.token)) {
      res.status(400).json({ error: 'Invalid token' });
      return;
    }

    const result = bindSession({
      token: req.body?.token,
      mac,
      username,
      server: req.body?.server,
      sessionTimeLeft: req.body?.sessionTimeLeft,
      routerId: parseInt(req.body?.routerId || '1', 10) || 1,
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/session/state - status page heartbeat / pause / logout snapshots
router.post('/state', (req: Request, res: Response) => {
  try {
    const token = req.body?.token;
    if (!isValidToken(token)) {
      res.status(400).json({ error: 'Valid token is required' });
      return;
    }

    const result = updateSessionState({
      token,
      event: req.body?.event,
      remaining: req.body?.remaining,
    });

    if (!result.ok) {
      res.status(404).json(result);
      return;
    }

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/session/validity - return expiration data for a MAC address
// Used by status.html as fallback when /data/{MAC}.txt is unavailable
router.get('/validity', (req: Request, res: Response) => {
  try {
    const mac = normalizeBodyMac(req.query?.mac);
    if (!MAC_RE.test(mac)) {
      res.status(400).json({ error: 'Valid mac query parameter is required' });
      return;
    }

    const db = getDb();

    // Look up the active session for this MAC
    const session = db
      .prepare(
        `SELECT ds.remaining_seconds, ds.total_seconds, ds.status, ds.username, ds.last_seen,
                v.duration_minutes, v.expires_at as voucher_expires
         FROM device_sessions ds
         LEFT JOIN vouchers v ON v.username = ds.username AND v.router_id = ds.router_id
         WHERE ds.mac_address = ? AND ds.router_id = 1
         ORDER BY ds.last_seen DESC LIMIT 1`
      )
      .get(mac) as any;

    if (!session) {
      res.json({ validity: null, remaining: 0 });
      return;
    }

    // Calculate expiration: if we have remaining_seconds, expiration = now + remaining
    let expirationDate: string | null = null;
    if (session.remaining_seconds > 0) {
      const expTime = Date.now() + session.remaining_seconds * 1000;
      expirationDate = new Date(expTime).toISOString();
    } else if (session.voucher_expires) {
      expirationDate = session.voucher_expires;
    } else if (session.duration_minutes > 0 && session.last_seen) {
      const startTime = new Date(session.last_seen + 'Z').getTime();
      const expTime = startTime + session.duration_minutes * 60 * 1000;
      expirationDate = new Date(expTime).toISOString();
    }

    res.json({
      validity: expirationDate,
      remaining: session.remaining_seconds || 0,
      username: session.username || '',
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
