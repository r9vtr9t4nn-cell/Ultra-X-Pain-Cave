const APP_ORIGIN = "https://r9vtr9t4nn-cell.github.io";
const GARMIN_BASE = "https://personal.connectapi.garmin.com";
const TOKEN_URL = GARMIN_BASE + "/personalapitoken-service/personal-api/personal-api-key/token";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type":"application/json; charset=utf-8",
    "access-control-allow-origin":APP_ORIGIN,
    "access-control-allow-headers":"authorization, content-type",
    "access-control-allow-methods":"GET, POST, PUT, OPTIONS",
    "vary":"Origin", "cache-control":"no-store"
  }});
}
async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
async function safeEqual(a,b) {
  const x=await digest(a), y=await digest(b);
  let diff=0; for(let i=0;i<x.length;i++) diff|=x[i]^y[i];
  return diff===0;
}
function activityArray(payload) {
  if(Array.isArray(payload)) return payload;
  if(Array.isArray(payload?.activities)) return payload.activities;
  if(Array.isArray(payload?.activityList)) return payload.activityList;
  return [];
}
function mapActivity(a) {
  const type = a.activityType?.typeKey || a.activityType?.typeName || a.activityType || "other";
  const date = a.startTimeLocal || a.startTimeGMT || a.startTime || "";
  return {
    id:String(a.activityId ?? a.activityUUID ?? ""),
    name:a.activityName || a.name || "Garmin activity",
    type:String(type),
    date:String(date).slice(0,10),
    distance:Number(a.distance ?? a.distanceInMeters ?? 0),
    duration:Number(a.duration ?? a.movingDuration ?? 0),
    elevation:Number(a.elevationGain ?? a.totalElevationGain ?? a.elevation_gain ?? 0),
    averageHr:Number(a.averageHR ?? a.averageHeartRate ?? a.avgHR ?? 0),
    maxHr:Number(a.maxHR ?? a.maxHeartRate ?? 0),
    averageSpeed:Number(a.averageSpeed ?? a.avgSpeed ?? 0),
    averageCadence:Number(a.averageRunningCadenceInStepsPerMinute ?? a.averageRunningCadence ?? a.avgRunningCadence ?? a.averageBikeCadence ?? 0),
    maxCadence:Number(a.maxRunningCadenceInStepsPerMinute ?? a.maxRunningCadence ?? a.maxBikeCadence ?? 0),
    calories:Number(a.calories ?? a.activeCalories ?? 0)
  };
}
async function ensureTables(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS garmin_activities (
    activity_id TEXT PRIMARY KEY, activity_name TEXT, activity_type TEXT, start_date TEXT,
    distance REAL, duration REAL, elevation_gain REAL, average_hr REAL,
    imported_at TEXT DEFAULT CURRENT_TIMESTAMP,
    max_hr REAL, average_speed REAL, average_cadence REAL, max_cadence REAL, calories REAL
  )`).run();
  for (const column of ["max_hr REAL","average_speed REAL","average_cadence REAL","max_cadence REAL","calories REAL"]) {
    try { await db.prepare("ALTER TABLE garmin_activities ADD COLUMN "+column).run(); } catch (_) {}
  }
  await db.prepare(`CREATE TABLE IF NOT EXISTS garmin_sync_state (
    id INTEGER PRIMARY KEY CHECK(id=1), last_sync_at TEXT, activity_count INTEGER
  )`).run();
}
async function getGarminToken(env, apiKey = env.GARMIN_PERSONAL_API_KEY) {
  const res=await fetch(TOKEN_URL,{method:"POST",headers:{Authorization:"ApiKey "+apiKey,Accept:"*/*"}});
  const body=await res.text();
  if(!res.ok) { console.error("Garmin token endpoint rejected request", {status:res.status,statusText:res.statusText}); throw new Error("Garmin token request failed ("+res.status+"). Check that the Personal API key is valid and has not expired."); }
  const token=body.trim().replace(/^"|"$/g,"");
  if(!token) throw new Error("Garmin did not return an access token.");
  return token;
}
async function garminJson(token, path) {
  const res = await fetch(GARMIN_BASE + path, {headers:{Authorization:"Bearer "+token,Accept:"*/*"}});
  const raw = await res.text();
  if (!res.ok) throw new Error("Garmin recovery request failed ("+res.status+") for "+path.split("?")[0]+".");
  try { return raw ? JSON.parse(raw) : null; }
  catch (_) { throw new Error("Garmin returned unreadable recovery data."); }
}
async function getRecovery(env, days, apiKey) {
  const token = await getGarminToken(env, apiKey);
  const end = new Date();
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const iso = d => d.toISOString().slice(0,10);
  const from = iso(start), to = iso(end);
  const dates = Array.from({length:days},(_,i)=>{const d=new Date(start);d.setUTCDate(d.getUTCDate()+i);return iso(d);});
  const results = await Promise.allSettled([
    garminJson(token, "/sleep-service/sleep/dailySleepSummariesByDate?startDate="+from+"&endDate="+to),
    garminJson(token, "/hrv-service/hrv/daily/"+from+"/"+to),
    garminJson(token, "/usersummary-service/v2/dailysummaries?startDate="+from+"&endDate="+to),
    Promise.all(dates.map(async date=>{const value=await garminJson(token,"/wellness-service/wellness/dailyHeartRate?date="+date);return {calendarDate:date,...(value||{})};}))
  ]);
  const names = ["sleep","hrv","dailySummaries","heartRates"];
  const output = {ok:true,fromDate:from,toDate:to,daysRequested:days};
  const errors = [];
  results.forEach((r,i) => {
    if (r.status === "fulfilled") output[names[i]] = r.value;
    else { output[names[i]] = null; errors.push(names[i]+": "+r.reason.message); }
  });
  output.errors = errors;
  if (errors.length === names.length) throw new Error(errors.join(" "));
  return output;
}
async function syncGarmin(env) {
  const token=await getGarminToken(env);
  let start=0, total=0, pages=0;
  while(pages<200) {
    const url=new URL(GARMIN_BASE+"/activitylist-service/activities/search/activities");
    url.searchParams.set("start",String(start));
    url.searchParams.set("limit","100");
    const res=await fetch(url,{headers:{Authorization:"Bearer "+token,Accept:"*/*"}});
    const raw=await res.text();
    if(!res.ok) throw new Error("Garmin activity request failed ("+res.status+"). "+raw.slice(0,180));
    let payload; try{payload=JSON.parse(raw)}catch{throw new Error("Garmin returned an unreadable activity response.");}
    const list=activityArray(payload);
    if(!list.length) break;
    const statements=[];
    for(const item of list) {
      const a=mapActivity(item); if(!a.id) continue;
      statements.push(env.DB.prepare(`INSERT OR REPLACE INTO garmin_activities
        (activity_id,activity_name,activity_type,start_date,distance,duration,elevation_gain,average_hr,max_hr,average_speed,average_cadence,max_cadence,calories,imported_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`)
        .bind(a.id,a.name,a.type,a.date,a.distance,a.duration,a.elevation,a.averageHr||null,a.maxHr||null,a.averageSpeed||null,a.averageCadence||null,a.maxCadence||null,a.calories||null));
    }
    if(statements.length) { for(let i=0;i<statements.length;i+=100) await env.DB.batch(statements.slice(i,i+100)); total+=statements.length; }
    start+=list.length; pages++;
    if(list.length<1000) break;
  }
  const now=new Date().toISOString();
  await env.DB.prepare(`INSERT INTO garmin_sync_state (id,last_sync_at,activity_count) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET last_sync_at=excluded.last_sync_at,activity_count=excluded.activity_count`)
    .bind(now,total).run();
  return {imported:total,lastSyncAt:now};
}

const SESSION_DAYS = 30;
const PASSWORD_ITERATIONS = 100000;
const encoder = new TextEncoder();
function bytesToB64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
function b64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
function randomId(bytes=32) {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return bytesToB64(value).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
}
async function passwordHash(password, salt) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name:"PBKDF2",salt: b64ToBytes(salt),iterations:PASSWORD_ITERATIONS,hash:"SHA-256"},material,256);
  return bytesToB64(new Uint8Array(bits));
}
async function createSession(db, userId) {
  const token = randomId(32), tokenHash = bytesToB64(await digest(token));
  const expires = new Date(Date.now()+SESSION_DAYS*86400000).toISOString();
  await db.prepare("INSERT INTO auth_sessions (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)")
    .bind(randomId(16),userId,tokenHash,expires).run();
  return {token,expiresAt:expires};
}
async function authenticatedUser(request, env) {
  const auth=request.headers.get("authorization")||"";
  const token=auth.startsWith("Bearer ")?auth.slice(7):"";
  if(!token) return null;
  const tokenHash=bytesToB64(await digest(token));
  const row=await env.DB.prepare(`SELECT u.id,u.email,u.display_name
    FROM auth_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.disabled_at IS NULL`)
    .bind(tokenHash,new Date().toISOString()).first();
  if(row) await env.DB.prepare("UPDATE auth_sessions SET last_seen_at=CURRENT_TIMESTAMP WHERE token_hash=?").bind(tokenHash).run();
  return row||null;
}
async function raceDatabase(db) {
  // Prefer a read-after-write D1 session, but remain compatible with bindings
  // or runtimes where sessions are unavailable.
  try {
    if (typeof db.withSession === "function") {
      const session = db.withSession("first-primary");
      await session.prepare("SELECT 1 AS ready").first();
      return session;
    }
  } catch (error) {
    console.warn("D1 primary session unavailable; using the database binding directly.", error);
  }
  return db;
}
async function ensureAccountTables(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    disabled_at TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id, expires_at)").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS athlete_state (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS athlete_race_goals (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, races_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS garmin_connections (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, api_key_ciphertext TEXT NOT NULL, connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS intervals_connections (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, api_key_ciphertext TEXT NOT NULL, athlete_id TEXT, connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS athlete_garmin_activities (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, activity_id TEXT NOT NULL, activity_name TEXT, activity_type TEXT, start_date TEXT, distance REAL, duration REAL, elevation_gain REAL, average_hr REAL, max_hr REAL, average_speed REAL, average_cadence REAL, max_cadence REAL, calories REAL, imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,activity_id))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS athlete_garmin_sync_state (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, last_sync_at TEXT, activity_count INTEGER)`).run();
}
async function authRoute(request, env, url) {
  if(!env.DB || !env.LONGGAME_INVITE_CODE) return response({error:"Account service is not configured. Add the D1 binding and LONGGAME_INVITE_CODE secret."},503);
  await ensureAccountTables(env.DB);
  const path=url.pathname;
  if(path==="/api/auth/register" && request.method==="POST") {
    const body=await request.json();
    const email=String(body.email||"").trim().toLowerCase();
    const displayName=String(body.displayName||"").trim();
    const password=String(body.password||"");
    const inviteCode=String(body.inviteCode||"");
    if(!email || email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response({error:"Enter a valid email address."},400);
    if(!displayName || displayName.length>80) return response({error:"Enter a display name (maximum 80 characters)."},400);
    if(password.length<12 || password.length>128) return response({error:"Password must be 12–128 characters."},400);
    if(!(await safeEqual(inviteCode,env.LONGGAME_INVITE_CODE))) return response({error:"Invite code is incorrect."},403);
    const exists=await env.DB.prepare("SELECT id FROM users WHERE email=? COLLATE NOCASE").bind(email).first();
    if(exists) return response({error:"An account with that email already exists."},409);
    const id=randomId(16), salt=randomId(16), hash=await passwordHash(password,salt);
    await env.DB.prepare("INSERT INTO users (id,email,display_name,password_salt,password_hash) VALUES (?,?,?,?,?)")
      .bind(id,email,displayName,salt,hash).run();
    const session=await createSession(env.DB,id);
    return response({ok:true,user:{id,email,displayName},...session},201);
  }
  if(path==="/api/auth/login" && request.method==="POST") {
    const body=await request.json(), email=String(body.email||"").trim().toLowerCase(), password=String(body.password||"");
    const user=await env.DB.prepare("SELECT id,email,display_name,password_salt,password_hash FROM users WHERE email=? COLLATE NOCASE AND disabled_at IS NULL").bind(email).first();
    if(!user || !(await safeEqual(await passwordHash(password,user.password_salt),user.password_hash))) return response({error:"Email or password is incorrect."},401);
    const session=await createSession(env.DB,user.id);
    return response({ok:true,user:{id:user.id,email:user.email,displayName:user.display_name},...session});
  }
  const user=await authenticatedUser(request,env);
  if(!user) return response({error:"Please sign in again."},401);
  if(path==="/api/auth/me" && request.method==="GET") return response({ok:true,user:{id:user.id,email:user.email,displayName:user.display_name}});
  if(path.startsWith("/api/account/garmin/")) return await accountGarminRoute(request,env,url,user);
  if(path.startsWith("/api/account/intervals/")) return await accountIntervalsRoute(request,env,url,user);
  if(path==="/api/auth/logout" && request.method==="POST") {
    const token=(request.headers.get("authorization")||"").slice(7);
    await env.DB.prepare("UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=?").bind(bytesToB64(await digest(token))).run();
    return response({ok:true});
  }
  if(path==="/api/races" && request.method==="GET") {
    // Start on D1 primary so a refresh cannot read a lagging replica after a successful save.
    const raceDb=await raceDatabase(env.DB);
    let row=await raceDb.prepare("SELECT races_json FROM athlete_race_goals WHERE user_id=?").bind(user.id).first();
    let races=[];
    if(row) {
      try { races=JSON.parse(row.races_json); } catch { return response({error:"Saved race goals are unreadable."},500); }
      if(!Array.isArray(races)) races=[];
    }
    // Recover legacy race goals if the dedicated row is missing OR empty.
    if(!races.length) {
      const legacy=await raceDb.prepare("SELECT state_json FROM athlete_state WHERE user_id=?").bind(user.id).first();
      let migrated=[];
      if(legacy) { try { const old=JSON.parse(legacy.state_json); if(Array.isArray(old.raceGoals)) migrated=old.raceGoals; } catch {} }
      if(migrated.length) {
        await raceDb.prepare(`INSERT INTO athlete_race_goals (user_id,races_json,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)
          ON CONFLICT(user_id) DO UPDATE SET races_json=excluded.races_json,updated_at=CURRENT_TIMESTAMP`)
          .bind(user.id,JSON.stringify(migrated)).run();
        races=migrated;
      } else if(!row) {
        await raceDb.prepare("INSERT INTO athlete_race_goals (user_id,races_json) VALUES (?,?)").bind(user.id,"[]").run();
      }
    }
    return response({ok:true,races});
  }
  if(path==="/api/races" && request.method==="PUT") {
    const raceDb=await raceDatabase(env.DB);
    const raw=await request.text();
    if(raw.length>100000) return response({error:"Race list is too large."},413);
    let body; try { body=JSON.parse(raw); } catch { return response({error:"Invalid JSON body."},400); }
    if(!body || !Array.isArray(body.races) || body.races.length>100) return response({error:"A race list is required (maximum 100)."},400);
    for(const race of body.races) {
      if(!race || typeof race!=="object" || Array.isArray(race) || !String(race.name||"").trim() || !Number.isFinite(Number(race.distance)) || Number(race.distance)<=0) return response({error:"Each race needs a name and valid distance."},400);
    }
    const racesJson=JSON.stringify(body.races);
    await raceDb.prepare(`INSERT INTO athlete_race_goals (user_id,races_json,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET races_json=excluded.races_json,updated_at=CURRENT_TIMESTAMP`)
      .bind(user.id,racesJson).run();
    // Keep the legacy state copy aligned so older clients and recovery paths cannot resurrect deleted races.
    const legacyState=await env.DB.prepare("SELECT state_json FROM athlete_state WHERE user_id=?").bind(user.id).first();
    if(legacyState) {
      try {
        const state=JSON.parse(legacyState.state_json);
        state.raceGoals=body.races;
        await env.DB.prepare("UPDATE athlete_state SET state_json=?,updated_at=CURRENT_TIMESTAMP WHERE user_id=?").bind(JSON.stringify(state),user.id).run();
      } catch {}
    }
    const saved=await raceDb.prepare("SELECT races_json FROM athlete_race_goals WHERE user_id=?").bind(user.id).first();
    let races=[]; try { races=JSON.parse(saved.races_json); } catch { return response({error:"Race save verification failed."},500); }
    return response({ok:true,races,savedAt:new Date().toISOString()});
  }
  if(path==="/api/state" && request.method==="GET") {
    const stateDb=await raceDatabase(env.DB);
    const row=await stateDb.prepare("SELECT state_json,updated_at FROM athlete_state WHERE user_id=?").bind(user.id).first();
    let state={};
    if(row) { try { state=JSON.parse(row.state_json); } catch { return response({error:"Saved athlete data is unreadable."},500); } }
    return response({ok:true,state,updatedAt:row?.updated_at||null});
  }
  if(path==="/api/state" && request.method==="PUT") {
    const raw=await request.text();
    if(raw.length>1500000) return response({error:"Athlete data is too large (1.5 MB maximum)."},413);
    let body; try { body=JSON.parse(raw); } catch { return response({error:"Invalid JSON body."},400); }
    if(!body || typeof body.state!=="object" || body.state===null || Array.isArray(body.state)) return response({error:"A state object is required."},400);
    await env.DB.prepare(`INSERT INTO athlete_state (user_id,state_json,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET state_json=excluded.state_json,updated_at=CURRENT_TIMESTAMP`)
      .bind(user.id,JSON.stringify(body.state)).run();
    return response({ok:true,savedAt:new Date().toISOString()});
  }
  return response({error:"Not found"},404);
}


async function encryptionKey(env) {
 if(!env.LONGGAME_ENCRYPTION_KEY) throw new Error("Garmin credential encryption is not configured.");
 return crypto.subtle.importKey("raw",await digest(env.LONGGAME_ENCRYPTION_KEY),"AES-GCM",false,["encrypt","decrypt"]);
}
async function encryptSecret(env,secret) {
 const iv=crypto.getRandomValues(new Uint8Array(12)),key=await encryptionKey(env);
 const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,encoder.encode(secret));
 return bytesToB64(new Uint8Array([...iv,...new Uint8Array(cipher)]));
}
async function decryptSecret(env,packed) {
 const bytes=b64ToBytes(packed),iv=bytes.slice(0,12),cipher=bytes.slice(12),key=await encryptionKey(env);
 return new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv},key,cipher));
}
async function accountGarminRoute(request,env,url,user) {
 const path=url.pathname;
 if(path==="/api/account/garmin/connect" && request.method==="POST") {
  const body=await request.json(),apiKey=String(body.apiKey||"").trim();
  if(apiKey.length<20 || apiKey.length>1000) return response({error:"Enter a valid Garmin Personal API key."},400);
  const encrypted=await encryptSecret(env,apiKey);
  await env.DB.prepare("INSERT INTO garmin_connections (user_id,api_key_ciphertext) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET api_key_ciphertext=excluded.api_key_ciphertext,updated_at=CURRENT_TIMESTAMP").bind(user.id,encrypted).run();
  return response({ok:true,connected:true});
 }
 if(path==="/api/account/garmin/status" && request.method==="GET") {
  const row=await env.DB.prepare("SELECT connected_at FROM garmin_connections WHERE user_id=?").bind(user.id).first();
  return response({ok:true,connected:!!row,connectedAt:row?.connected_at||null});
 }
 if(path==="/api/account/garmin/disconnect" && request.method==="POST") {
  await env.DB.prepare("DELETE FROM garmin_connections WHERE user_id=?").bind(user.id).run();
  return response({ok:true});
 }
 const row=await env.DB.prepare("SELECT api_key_ciphertext FROM garmin_connections WHERE user_id=?").bind(user.id).first();
 if(!row) return response({error:"Connect your Garmin account in Settings first."},400);
 const apiKey=await decryptSecret(env,row.api_key_ciphertext);
 if(path==="/api/account/garmin/recovery" && request.method==="GET") {
  const n=Number(url.searchParams.get("days")||14),days=Math.max(1,Math.min(30,Number.isFinite(n)?Math.floor(n):14));
  return response(await getRecovery(env,days,apiKey));
 }
 if(path==="/api/account/garmin/sync" && request.method==="POST") {
  const token=await getGarminToken(env,apiKey);let start=0,total=0,pages=0;
  while(pages<200) {
   const target=new URL(GARMIN_BASE+"/activitylist-service/activities/search/activities");
   target.searchParams.set("start",String(start));target.searchParams.set("limit","100");
   const res=await fetch(target,{headers:{Authorization:"Bearer "+token,Accept:"*/*"}});
   const raw=await res.text();if(!res.ok)throw new Error("Garmin activity request failed ("+res.status+").");
   let payload;try{payload=JSON.parse(raw)}catch{throw new Error("Garmin returned unreadable activity data.");}
   const list=activityArray(payload);if(!list.length)break;
   const statements=[];
   for(const item of list){const a=mapActivity(item);if(!a.id)continue;
    statements.push(env.DB.prepare("INSERT OR REPLACE INTO athlete_garmin_activities (user_id,activity_id,activity_name,activity_type,start_date,distance,duration,elevation_gain,average_hr,max_hr,average_speed,average_cadence,max_cadence,calories,imported_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)").bind(user.id,a.id,a.name,a.type,a.date,a.distance,a.duration,a.elevation,a.averageHr||null,a.maxHr||null,a.averageSpeed||null,a.averageCadence||null,a.maxCadence||null,a.calories||null));
   }
   for(let i=0;i<statements.length;i+=100)await env.DB.batch(statements.slice(i,i+100));
   total+=statements.length;start+=list.length;pages++;if(list.length<100)break;
  }
  const now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO athlete_garmin_sync_state (user_id,last_sync_at,activity_count) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET last_sync_at=excluded.last_sync_at,activity_count=excluded.activity_count").bind(user.id,now,total).run();
  return response({ok:true,imported:total,lastSyncAt:now});
 }
 if(path==="/api/account/garmin/activities" && request.method==="GET") {
  const rows=await env.DB.prepare("SELECT activity_id,activity_name,activity_type,start_date,distance,duration,elevation_gain,average_hr,max_hr,average_speed,average_cadence,max_cadence,calories FROM athlete_garmin_activities WHERE user_id=? ORDER BY start_date DESC LIMIT 2000").bind(user.id).all();
  const state=await env.DB.prepare("SELECT last_sync_at,activity_count FROM athlete_garmin_sync_state WHERE user_id=?").bind(user.id).first();
  return response({activities:rows.results||[],sync:state||null});
 }
 return response({error:"Not found"},404);
}

async function accountIntervalsRoute(request,env,url,user) {
 const path=url.pathname;
 if(path==="/api/account/intervals/connect" && request.method==="POST") {
  const body=await request.json(),apiKey=String(body.apiKey||"").trim();
  if(apiKey.length<12 || apiKey.length>1000) return response({error:"Enter a valid Intervals.icu API key."},400);
  const encrypted=await encryptSecret(env,apiKey);
  await env.DB.prepare("INSERT INTO intervals_connections (user_id,api_key_ciphertext,athlete_id) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET api_key_ciphertext=excluded.api_key_ciphertext,athlete_id=excluded.athlete_id,updated_at=CURRENT_TIMESTAMP")
   .bind(user.id,encrypted,String(body.athleteId||"").slice(0,80)||null).run();
  return response({ok:true,connected:true});
 }
 if(path==="/api/account/intervals/status" && request.method==="GET") {
  const row=await env.DB.prepare("SELECT athlete_id,connected_at FROM intervals_connections WHERE user_id=?").bind(user.id).first();
  return response({ok:true,connected:!!row,athleteId:row?.athlete_id||null,connectedAt:row?.connected_at||null});
 }
 if(path==="/api/account/intervals/disconnect" && request.method==="POST") {
  await env.DB.prepare("DELETE FROM intervals_connections WHERE user_id=?").bind(user.id).run();
  return response({ok:true});
 }
 if(path==="/api/account/intervals/request" && (request.method==="GET" || request.method==="POST" || request.method==="PUT")) {
  const row=await env.DB.prepare("SELECT api_key_ciphertext,athlete_id FROM intervals_connections WHERE user_id=?").bind(user.id).first();
  if(!row) return response({error:"Connect your Intervals.icu account in Settings first."},400);
  const apiKey=await decryptSecret(env,row.api_key_ciphertext);
  const targetPath=String(url.searchParams.get("path")||"");
  if(!targetPath.startsWith("/athlete") || targetPath.includes("..") || targetPath.includes("://") || targetPath.length>500)
   return response({error:"Unsupported Intervals.icu endpoint."},400);
  const target=new URL("https://intervals.icu/api/v1"+targetPath);
  const headers={"Authorization":"Basic "+btoa("API_KEY:"+apiKey),"Accept":"application/json"};
  let body;
  if(request.method!=="GET") { const raw=await request.text(); if(raw.length>500000)return response({error:"Request body too large."},413); body=raw; headers["Content-Type"]="application/json"; }
  const upstream=await fetch(target,{method:request.method,headers,body});
  const raw=await upstream.text();
  return new Response(raw,{status:upstream.status,headers:{"content-type":upstream.headers.get("content-type")||"application/json","access-control-allow-origin":APP_ORIGIN,"vary":"Origin","cache-control":"no-store"}});
 }
 return response({error:"Not found"},404);
}

function allowedOrigin(origin) {
  if (!origin) return null;
  if (origin === APP_ORIGIN || origin === "https://ultra-x-pain-cave.pages.dev") return origin;
  // Allow Cloudflare Pages preview deployments for this project only.
  if (/^https:\/\/[a-z0-9-]+\.ultra-x-pain-cave\.pages\.dev$/i.test(origin)) return origin;
  return null;
}

function applyCors(result, origin) {
  const headers = new Headers(result.headers);
  const allowed = allowedOrigin(origin);
  if (allowed) {
    headers.set("access-control-allow-origin", allowed);
    headers.set("access-control-allow-headers", "authorization, content-type");
    headers.set("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    headers.set("vary", "Origin");
  }
  return new Response(result.body, { status: result.status, statusText: result.statusText, headers });
}

export default {
  async fetch(request,env) {
    const origin = request.headers.get("Origin");
    let result;
    if (request.method === "OPTIONS") {
      result = new Response(null, { status: 204, headers: {
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        "access-control-max-age": "86400"
      }});
      if (origin && !allowedOrigin(origin)) return response({error:"Origin not allowed"},403);
      return applyCors(result, origin);
    }
    if (origin && !allowedOrigin(origin)) return response({error:"Origin not allowed"},403);
    try {
      result = await routeRequest(request, env);
    } catch (error) {
      console.error("Worker request error", error);
      result = response({error:"Worker request failed. Check the Worker logs."},500);
    }
    return applyCors(result, origin);
  }
};

async function routeRequest(request,env) {
    const url=new URL(request.url);
    if(url.pathname==="/health" && request.method==="GET") return response({ok:true,service:"The Long Game account service"});
    if(url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/api/account/garmin/") || url.pathname.startsWith("/api/account/intervals/") || url.pathname==="/api/state" || url.pathname==="/api/races") {
      try { return await authRoute(request,env,url); }
      catch(error) { console.error("Account service error",error); return response({error:"Account service error",detail:String(error?.message||error||"Unknown error").slice(0,500)},500); }
    }
    if(!env.DB || !env.GARMIN_PERSONAL_API_KEY || !env.LONGGAME_APP_PASSWORD)
      return response({error:"Worker configuration incomplete. Check DB binding and required secrets."},500);
    const auth=request.headers.get("authorization")||"";
    const supplied=auth.startsWith("Bearer ")?auth.slice(7):"";
    if(!supplied || !(await safeEqual(supplied,env.LONGGAME_APP_PASSWORD)))
      return response({error:"App passcode incorrect."},401);
    try {
      await ensureTables(env.DB);
      if(url.pathname==="/api/recovery" && request.method==="GET") {
        const rawDays=Number(url.searchParams.get("days")||14);
        const days=Math.max(1,Math.min(30,Number.isFinite(rawDays)?Math.floor(rawDays):14));
        const result=await getRecovery(env,days);
        return response(result);
      }
      if(url.pathname==="/api/sync" && request.method==="POST") {
        const result=await syncGarmin(env);
        return response({ok:true,...result});
      }
      if(url.pathname==="/api/activities" && request.method==="GET") {
        const rows=await env.DB.prepare(`SELECT activity_id,activity_name,activity_type,start_date,distance,duration,elevation_gain,average_hr,max_hr,average_speed,average_cadence,max_cadence,calories
          FROM garmin_activities ORDER BY start_date DESC LIMIT 2000`).all();
        const state=await env.DB.prepare("SELECT last_sync_at,activity_count FROM garmin_sync_state WHERE id=1").first();
        return response({activities:rows.results||[],sync:state||null});
      }
      return response({error:"Not found"},404);
    } catch(error) {
      console.error("Garmin connector error",error);
      return response({error:error.message||"Garmin connector error"},500);
    }
}
