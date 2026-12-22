const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const crypto = require("crypto");
const rentals = require("./rental-service");
const { OAuth2Client } = require("google-auth-library");
const googleVerifier = new OAuth2Client();
const app = express();
app.use(cors());
const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) throw new Error("Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT in Render Environment.");
let account;
try { account = JSON.parse(raw); } catch { throw new Error("Firebase service account must be complete valid JSON."); }
if (account.private_key) account.private_key = account.private_key.replace(/\\n/g,"\n");
admin.initializeApp({credential:admin.credential.cert(account)});
const db=admin.firestore();
const env=(process.env.CASHFREE_ENV || "PRODUCTION").toUpperCase();
const base=env==="SANDBOX"?"https://sandbox.cashfree.com/pg":"https://api.cashfree.com/pg";
async function cf(path, body) {
 const r=await fetch(base+path,{method:body?"POST":"GET",headers:{"Content-Type":"application/json","x-client-id":process.env.CASHFREE_APP_ID,"x-client-secret":process.env.CASHFREE_SECRET_KEY,"x-api-version":process.env.CASHFREE_API_VERSION||"2025-01-01"},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(25000)});
 const d=await r.json(); if(!r.ok) throw new Error(d.message||"Cashfree request failed"); return d;
}
async function plans(){
 const d=(await db.doc("settings/subscription").get()).data()||{};
 const price=(v,f)=>{const n=Number(v);if(!Number.isFinite(n)||n<1||n>100000||Math.round(n*100)/100!==n)throw new Error("Invalid subscription price in Firebase");return n;};
 return {plan1DayName:d.plan1DayName||"Monthly Plan",plan1DayPrice:price(d.plan1DayPrice,25),plan1YearName:d.plan1YearName||"Yearly Plan",plan1YearPrice:price(d.plan1YearPrice,99)};
}
async function verify(id){
 if(typeof id!=="string"||!/^[A-Za-z0-9_-]{1,64}$/.test(id))throw new Error("Invalid order ID");
 const ref=db.doc("payment_orders/"+id);
 const snap=await ref.get();if(!snap.exists)throw new Error("Order not recorded by updated backend; contact support for older payments.");
 const o=snap.data();
 if(o.status==="ACTIVE")return o.kind==="rental"?{kind:"rental",movieId:o.movieId,expiresAt:o.rentalExpiry}:{kind:"subscription"};
 const c=await cf("/orders/"+encodeURIComponent(id));
 if((c.order_id&&c.order_id!==id)||c.order_status!=="PAID"||c.order_currency!=="INR"||Number(c.order_amount)!==o.amount)throw new Error("Payment not confirmed or amount mismatch");
 if(o.kind==="rental")return rentals.activate(db,ref,Date.now(),admin.firestore.FieldValue.serverTimestamp());
 await db.runTransaction(async t=>{
 const latest=(await t.get(ref)).data();if(latest.status==="ACTIVE")return;
 const u=db.doc("users/"+o.uid);const d=(await t.get(u)).data()||{};
 const now=Date.now();const oldStart=typeof d.premiumStart==="number"?d.premiumStart:(d.premiumStart?.toMillis?.()||0);
 const legacyDuration=d.planType==="1_year"?365:30;
 const oldExpiry=Number(d.premiumExpiry)||oldStart+legacyDuration*86400000;
 const expiry=Math.max(now,d.status==="active"?oldExpiry:0)+o.days*86400000;
 t.set(u,{status:"active",planType:o.planType,premiumStart:now,premiumExpiry:expiry,lastOrderId:id,lastPaymentOrderId:id},{merge:true});
 t.set(ref,{status:"ACTIVE",premiumExpiry:expiry,activatedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
 });
 return {kind:"subscription"};
}
app.post("/api/webhook/cashfree",express.raw({type:"application/json"}),async(req,res)=>{
 try{
 const secret=process.env.CASHFREE_WEBHOOK_SECRET||process.env.CASHFREE_SECRET_KEY;
 const ts=req.get("x-webhook-timestamp"),sig=req.get("x-webhook-signature");
 if(!secret||!ts||!sig||!Buffer.isBuffer(req.body))return res.sendStatus(400);
 const a=Buffer.from(sig),b=Buffer.from(crypto.createHmac("sha256",secret).update(ts).update(req.body).digest("base64"));
 if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
 const event=JSON.parse(req.body.toString());
 if(event.data?.payment?.payment_status!=="SUCCESS")return res.sendStatus(200);
 await verify(event.data?.order?.order_id);res.sendStatus(200);
 }catch(e){console.error("Webhook:",e.message);res.sendStatus(500);}
});
app.use(express.json({limit:"100kb"}));
app.get("/",(_,res)=>res.send("Mangalore Movies Backend is Running!"));
app.get("/api/health",(_,res)=>res.json({ok:true,version:"2.0",environment:env}));
app.get("/api/plans",async(_,res)=>{try{res.set("Cache-Control","no-store").json({success:true,plans:await plans()});}catch(e){res.status(500).json({success:false,message:e.message});}});
async function auth(req,res,next){
 try{const token=(req.get("authorization")||"").match(/^Bearer (.+)$/i)?.[1];if(!token)throw Error();req.user=await admin.auth().verifyIdToken(token);next();}
 catch{res.status(401).json({success:false,message:"Sign in again or update your app: Firebase ID token required."});}
}
// Google sign-in migration. A verified Google ID token is required; never trust a typed email.
const googleClientId = String(process.env.GOOGLE_WEB_CLIENT_ID || "231087416311-qedmgn18v65e70hvpl2hcs9rprlsn7u9.apps.googleusercontent.com").trim();
const noStore = res => res.set("Cache-Control", "no-store");
const normalizeEmail = s => String(s || "").trim().toLowerCase();
const googleProvider = u => u?.providerData?.find(p => p.providerId === "google.com");
const accountBy = async fn => {
 try { return await fn(); } catch (e) { if (e.code === "auth/user-not-found") return null; throw e; }
};
// Account linking changes identity only, never the user's UID or entitlements.
const reservedEmails = new Set([
 "mangaloredesignmangaloredesign@gmail.com", "manvithchowta@gmail.com",
 ...String(process.env.ADMIN_EMAILS || "").split(",").map(normalizeEmail).filter(Boolean)
]);
const reservedAccount = u => reservedEmails.has(normalizeEmail(u?.email));
const recentAuth = claims => {
 const age = Math.floor(Date.now()/1000) - Number(claims?.auth_time);
 return Number.isFinite(age) && age >= -60 && age <= 600;
};
const bearerClaims = async (fa, req) => {
 const bearer = (req.get("authorization") || "").match(/^Bearer (.+)$/i)?.[1];
 if (!bearer) throw Error("Missing authentication");
 return fa.verifyIdToken(bearer, true);
};
async function verifiedGoogle(req, res) {
 noStore(res);
 if (!googleClientId) { res.status(503).json({message:"Google sign-in setup is incomplete. Contact support."}); return null; }
 const idToken = req.body?.idToken;
 if (typeof idToken !== "string" || !idToken || idToken.length > 12000) { res.status(400).json({message:"Select your Google account again."}); return null; }
 let p;
 try {
  const ticket = await googleVerifier.verifyIdToken({idToken, audience:googleClientId});
  p = ticket.getPayload();
  if (!p?.sub || !p.email || p.email_verified !== true) throw Error("Unverified");
 } catch (_) { res.status(401).json({message:"Google account verification failed. Please try again."}); return null; }
 return p;
}
app.post("/api/auth/google-status", async (req, res) => {
 noStore(res);
 const p = await verifiedGoogle(req, res);
 if (!p) return;
 if (reservedEmails.has(normalizeEmail(p.email))) return res.status(403).json({message:"Admin accounts cannot sign in to the subscriber app."});
 try {
  const fa = admin.auth();
  const [bySubject, byEmail] = await Promise.all([
   accountBy(() => fa.getUserByProviderUid("google.com", p.sub)),
   accountBy(() => fa.getUserByEmail(p.email))
  ]);
  if (req.body.mode === "link") {
   let old;
   try { old = await bearerClaims(fa, req); }
   catch (_) { return res.status(401).json({message:"Sign in to your existing account again."}); }
   const owner = await fa.getUser(old.uid);
   const provider = googleProvider(owner);
   if (owner.disabled || reservedAccount(owner))
    return res.status(403).json({message:"This account cannot be linked. Contact support."});
   if (!recentAuth(old) || (old.firebase?.sign_in_provider !== "password" &&
       !(old.firebase?.sign_in_provider === "google.com" && provider?.uid === p.sub)))
    return res.status(401).json({message:"Sign in with your existing password again before linking Google."});
   // A different verified Google email is allowed, but never take another UID.
   if ((bySubject && bySubject.uid !== owner.uid) || (byEmail && byEmail.uid !== owner.uid) ||
       (googleProvider(owner) && googleProvider(owner).uid !== p.sub))
    return res.status(409).json({message:"This Google account belongs to another account. Contact support; your subscription has not changed."});
   return res.json({ok:true,uid:owner.uid,mode:"link",email:p.email});
  }
  if (bySubject) {
   if (bySubject.disabled || reservedAccount(bySubject) || (byEmail && byEmail.uid !== bySubject.uid))
    return res.status(409).json({message:"Account conflict. Contact support."});
   return res.json({ok:true,uid:bySubject.uid,mode:"existing"});
  }
  if (byEmail) {
   if (byEmail.disabled || reservedAccount(byEmail) || googleProvider(byEmail)) return res.status(409).json({message:"Account conflict. Contact support."});
   return res.json({ok:true,mode:"link_required"});
  }
  return res.json({ok:true,mode:"new"});
 } catch (_) { return res.status(503).json({message:"Account verification unavailable. Please retry."}); }
});

// Finish only after Firebase has actually linked the verified Google subject
// to the signed-in UID. Repeating the call safely repairs interrupted writes.
app.post("/api/auth/google-link-complete", async (req, res) => {
 noStore(res);
 const p = await verifiedGoogle(req, res);
 if (!p) return;
 if (reservedEmails.has(normalizeEmail(p.email)))
  return res.status(403).json({message:"Admin accounts cannot sign in to the subscriber app."});
 try {
  const fa = admin.auth();
  let claims;
  try { claims = await bearerClaims(fa, req); }
  catch (_) { return res.status(401).json({message:"Sign in to Google again to finish linking."}); }
  if (!recentAuth(claims) || claims.firebase?.sign_in_provider !== "google.com")
   return res.status(401).json({message:"Sign in to Google again to finish linking."});
  const owner = await fa.getUser(claims.uid);
  const provider = googleProvider(owner);
  if (owner.disabled || reservedAccount(owner) || provider?.uid !== p.sub ||
      normalizeEmail(provider.email) !== normalizeEmail(p.email))
   return res.status(403).json({message:"Google account verification failed. Your subscription has not changed."});
  const [bySubject, byEmail] = await Promise.all([
   accountBy(() => fa.getUserByProviderUid("google.com", p.sub)),
   accountBy(() => fa.getUserByEmail(p.email))
  ]);
  if (bySubject?.uid !== owner.uid || (byEmail && byEmail.uid !== owner.uid))
   return res.status(409).json({message:"This Google account belongs to another account. Contact support."});
  const name = (typeof p.name === "string" ? p.name.trim().slice(0,200) : "") ||
    provider.displayName || owner.displayName || "Subscriber";
  const identityChanged = normalizeEmail(owner.email) !== normalizeEmail(p.email) ||
    !owner.emailVerified || owner.displayName !== name;
  if (identityChanged) {
   // Admin SDK enforces email uniqueness even if an account was created concurrently.
   await fa.updateUser(owner.uid, {email:p.email,emailVerified:true,displayName:name});
  }
  const ref = db.doc("users/" + owner.uid);
  await db.runTransaction(async t => {
   const snap = await t.get(ref);
   // Do not create an empty profile here: new users complete their mobile number first.
   if (snap.exists && (snap.data()?.email !== p.email || snap.data()?.name !== name))
    t.update(ref,{email:p.email,name});
  });
  return res.json({ok:true,uid:owner.uid,email:p.email,name,identityChanged});
 } catch (e) {
  if (["auth/email-already-exists","auth/credential-already-in-use"].includes(e.code))
   return res.status(409).json({message:"This Google email is already in use. Contact support."});
  return res.status(503).json({message:"Unable to finish linking. Sign in to Google again to retry; your subscription is safe."});
 }
});

// Contact phone is required, NOT an authenticated/OTP-verified phone credential.
const validContact = value => {
 const n = String(value || "").trim();
 if (/^\d{10}$/.test(n)) return n;
 if (!/^\+[1-9]\d{7,14}$/.test(n)) return "";
 if (n.startsWith("+91") && n.length !== 13) return "";
 return n;
};
app.post("/api/auth/profile", auth, async (req, res) => {
 noStore(res);
 try {
  const user = await admin.auth().getUser(req.user.uid);
  if (user.disabled || reservedAccount(user) || !user.emailVerified || !googleProvider(user) ||
      normalizeEmail(googleProvider(user)?.email) !== normalizeEmail(user.email) ||
      req.user.firebase?.sign_in_provider !== "google.com")
   return res.status(403).json({message:"Verify your Google account first."});
  const ref = db.doc("users/" + user.uid);
  const hasMobile = Object.prototype.hasOwnProperty.call(req.body || {}, "mobile");
  const mobile = hasMobile ? validContact(req.body.mobile) : "";
  if (hasMobile && !mobile) return res.status(400).json({message:"Enter a valid mobile number."});
  const result = await db.runTransaction(async t => {
   const snap = await t.get(ref);
   const existing = validContact(snap.data()?.mobile);
   // Repair the subscriber document after an interrupted identity-only migration.
   const changes = {};
   if (snap.exists) {
    if (snap.data()?.email !== user.email) changes.email = user.email;
    if (user.displayName && snap.data()?.name !== user.displayName) changes.name = user.displayName;
   }
   if (!hasMobile) {
    if (Object.keys(changes).length) t.update(ref, changes);
    return {mobile:existing,requiresMobile:!existing};
   }
   if (snap.exists) {
    // Contact update must not overwrite premium status, expiry, orders, TV linkage or dates.
    t.update(ref,{...changes,mobile,mobileVerified:false});
   } else {
    t.set(ref,{name:user.displayName || "Subscriber",email:user.email,mobile,mobileVerified:false,
      status:"none",planType:"1_year",timestamp:admin.firestore.FieldValue.serverTimestamp()});
   }
   return {mobile,requiresMobile:false};
  });
  return res.json({ok:true,...result});
 } catch (_) { return res.status(503).json({message:"Unable to access your profile. Please retry."}); }
});

app.post("/api/create-order",auth,async(req,res)=>{
 try{
 const plan=req.body.planType||req.body.plan;
 if(!["1_day","monthly","1_year"].includes(plan))return res.status(400).json({message:"Select a valid subscription plan"});
 const p=await plans(),year=plan==="1_year",amount=year?p.plan1YearPrice:p.plan1DayPrice;
 if(req.body.expectedAmount!==undefined && Number(req.body.expectedAmount)!==amount)return res.status(409).json({success:false,message:"Subscription price changed. Please review the new price and retry."});
 const profile=(await db.doc("users/"+req.user.uid).get()).data()||{};
 const phone=String(req.body.customer_details?.customer_phone||profile.mobile||"").replace(/\D/g,"").replace(/^91(?=\d{10}$)/,"");
 if(!/^\d{10}$/.test(phone))return res.status(400).json({message:"Enter a valid 10-digit mobile number"});
 const id="MM_"+crypto.randomBytes(16).toString("hex");
 const ref=db.doc("payment_orders/"+id);
 await ref.set({kind:"subscription",uid:req.user.uid,planType:plan,amount,currency:"INR",environment:env,days:year?365:30,status:"PENDING",createdAt:admin.firestore.FieldValue.serverTimestamp()});
 const page=process.env.PAYMENT_PAGE_URL||"https://mangaloretv.netlify.app/payment.html";
 const url=page+(page.includes("?")?"&":"?")+"order_id="+id;
 const backend=(process.env.PUBLIC_BACKEND_URL||process.env.RENDER_EXTERNAL_URL||"").replace(/\/$/,"");
 const c=await cf("/orders",{order_id:id,order_amount:amount,order_currency:"INR",customer_details:{customer_id:req.user.uid,customer_phone:phone,...(req.user.email?{customer_email:req.user.email}:{})},order_meta:{return_url:url,...(backend?{notify_url:backend+"/api/webhook/cashfree"}:{})}});
 if(!c.payment_session_id)throw Error("Cashfree session missing");
 await ref.update({sessionHash:crypto.createHash("sha256").update(c.payment_session_id).digest("hex")});
 res.json({...c,success:true,order_id:id,order_amount:amount,amount,planType:plan});
 }catch(e){console.error("Create order:",e.message);res.status(502).json({success:false,message:e.message});}
});
app.post("/api/verify-payment",async(req,res)=>{
 try{const result=await verify(req.body.order_id);res.json({success:true,...result,message:result.kind==="rental"?"Movie rental activated successfully":"Premium activated successfully"});}
 catch(e){res.status(400).json({success:false,message:e.message});}
});
function adminOnly(req,res,next){
 const emails=(process.env.ADMIN_EMAILS||"").toLowerCase().split(",").map(x=>x.trim());
 if(req.user.email_verified&&req.user.email&&emails.includes(req.user.email.toLowerCase()))return next();
 res.sendStatus(403);
}
// Manual app-update metadata. The original JSON feed remains the default.
const MM_EXISTING_UPDATE_FEED='https://mangaloremovesautoupdate.netlify.app/update.json';
const mmUpdateRef=()=>db.doc('app_update_config/current');
function mmUpdateHttps(value,label){
 const url=typeof value==='string'?value.trim():'';
 let parsed;try{parsed=new URL(url);}catch(_){throw Error('Enter a valid HTTPS '+label+'.');}
 if(url.length>2048||parsed.protocol!=='https:'||!parsed.hostname||parsed.username||parsed.password||parsed.hash)throw Error('Enter an HTTPS '+label+' without credentials or fragment.');
 return url;
}
function mmUpdateBool(input,name){
 if(input?.[name]!==undefined&&typeof input[name]!=='boolean')throw Error(name+' must be true or false.');
 return input?.[name]===true;
}
function mmValidateUpdateRelease(input){
 const versionCode=input?.versionCode,versionName=typeof input?.versionName==='string'?input.versionName.trim():'';
 const releaseNotes=typeof input?.releaseNotes==='string'?input.releaseNotes.trim():'';
 if(!Number.isInteger(versionCode)||versionCode<1||versionCode>2100000000||!versionName||versionName.length>40||releaseNotes.length>3000)throw Error('Invalid version code, version name or release notes.');
 const apkUrl=mmUpdateHttps(input?.apkUrl,'manual APK download URL');
 const autoApkUrl=mmUpdateHttps(input?.autoApkUrl===undefined||input.autoApkUrl===''?apkUrl:input.autoApkUrl,'automatic APK download URL');
 return {versionCode,versionName,apkUrl,autoApkUrl,releaseNotes,forceUpdate:mmUpdateBool(input,'forceUpdate')};
}
function mmUpdateSettings(data){
 if(!data)return {source:'existing_feed',feedUrl:MM_EXISTING_UPDATE_FEED,autoCheck:false,release:null};
 if(data.mode==='feed')return {source:'custom_feed',feedUrl:mmUpdateHttps(data.feedUrl,'JSON feed URL'),autoCheck:mmUpdateBool(data,'autoCheck'),release:null};
 return {source:'admin',feedUrl:MM_EXISTING_UPDATE_FEED,autoCheck:mmUpdateBool(data,'autoCheck'),release:mmValidateUpdateRelease(data)};
}
// Version 6.7 clients continue to receive the same flat manual release format.
// A custom JSON feed is supported by the new config route, not older clients.
app.get('/api/app-update',async(req,res)=>{
 noStore(res);
 try{
  const snap=await mmUpdateRef().get(),config=mmUpdateSettings(snap.exists?snap.data():null);
  if(!config.release)return res.status(404).json({success:false,source:config.source});
  res.json(config.release);
 }catch(e){console.error('App update config:',e.message);res.status(503).json({message:'Update information unavailable.'});}
});
app.get('/api/app-update/config',async(req,res)=>{
 noStore(res);
 try{
  const snap=await mmUpdateRef().get();
  res.json(mmUpdateSettings(snap.exists?snap.data():null));
 }catch(e){res.status(503).json({message:'Update information unavailable.'});}
});
app.get('/api/admin/app-update',auth,adminOnly,async(req,res)=>{
 noStore(res);
 try{
  const snap=await mmUpdateRef().get(),config=mmUpdateSettings(snap.exists?snap.data():null);
  // Only the trusted fixed legacy URL is fetched on the server. Custom feed
  // URLs are delivered to Android and never fetched by this backend.
  if(config.source==='existing_feed'){
   try{
    const r=await fetch(MM_EXISTING_UPDATE_FEED,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(r.ok)config.release=mmValidateUpdateRelease(await r.json());
   }catch(_){}
  }
  res.json({success:true,...config});
 }catch(e){res.status(503).json({success:false,message:'Unable to load app update settings.'});}
});
app.post('/api/admin/app-update',auth,adminOnly,async(req,res)=>{
 noStore(res);
 try{
  if(req.body?.useExisting===true){await mmUpdateRef().delete();return res.json({success:true,...mmUpdateSettings(null)});}
  const autoCheck=mmUpdateBool(req.body,'autoCheck');
  const data=req.body?.mode==='feed'
   ?{mode:'feed',feedUrl:mmUpdateHttps(req.body.feedUrl,'JSON feed URL'),autoCheck}
   :{mode:'release',...mmValidateUpdateRelease(req.body),autoCheck};
  await mmUpdateRef().set({...data,updatedBy:req.user.uid,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({success:true,...mmUpdateSettings(data)});
 }catch(e){res.status(400).json({success:false,message:'Unable to save update settings: '+e.message});}
});
// End manual app-update metadata.

// Revenue reporting — verified Cashfree orders only, separate reported ad income.
// No payment or subscription entitlement is changed by these endpoints.
const mmRevenueMonth=ms=>new Date(ms+19800000).toISOString().slice(0,7);
const mmRevenueMonthOK=m=>typeof m==='string'&&/^20\d{2}-(0[1-9]|1[0-2])$/.test(m);
function mmRevenuePaise(amount,max=1000000000){
 if(typeof amount!=='number'||!Number.isFinite(amount)||amount<0||amount>max)return null;
 const p=Math.round(amount*100);return Math.abs(amount-p/100)<1e-8&&Number.isSafeInteger(p)?p:null;
}
function mmRevenueTime(order){
 const v=order.activatedAt;
 const ms=typeof order.activatedAtMs==='number'?order.activatedAtMs:typeof v==='number'?v:v?.toMillis?.();
 return typeof ms==='number'&&Number.isFinite(ms)&&ms>0&&ms<8640000000000000-19800000?ms:null;
}
function mmRevenueBucket(){return {subscriptionsPaise:0,rentalsPaise:0,subscriptionOrders:0,rentalOrders:0};}
function mmRevenueSummarize(orders,reports,month){
 const result={production:mmRevenueBucket(),legacy:mmRevenueBucket(),sandbox:mmRevenueBucket(),adsPaise:0,adMonths:0,unknownDateOrders:0,invalidOrders:0,invalidReports:0};
 for(const o of orders){
  if(o.status!=='ACTIVE')continue;
  const kind=o.kind==='rental'?'rental':o.kind==='subscription'||(!o.kind&&['1_day','monthly','1_year'].includes(o.planType))?'subscription':null;
  const paise=mmRevenuePaise(o.amount,100000);
  if(!kind||paise===null||paise===0||(o.currency&&o.currency!=='INR')){result.invalidOrders++;continue;}
  const ms=mmRevenueTime(o);
  if(!ms){result.unknownDateOrders++;if(month!=='all')continue;}
  else if(month!=='all'&&mmRevenueMonth(ms)!==month)continue;
  const e=o.environment==='PRODUCTION'?'production':o.environment==='SANDBOX'?'sandbox':'legacy',b=result[e];
  if(kind==='rental'){b.rentalsPaise+=paise;b.rentalOrders++;}else{b.subscriptionsPaise+=paise;b.subscriptionOrders++;}
 }
 for(const a of reports){
  if(!mmRevenueMonthOK(a.month)||a.currency!=='INR'||!Number.isSafeInteger(a.amountPaise)||a.amountPaise<0||a.amountPaise>100000000000){result.invalidReports++;continue;}
  if(month!=='all'&&a.month!==month)continue;
  result.adsPaise+=a.amountPaise;result.adMonths++;
 }
 return result;
}
async function mmRevenueRead(query,max=25000){
 // Bound each Firestore page and never silently truncate a report.
 const rows=[];let cursor=null;
 while(true){
  let q=query.orderBy(admin.firestore.FieldPath.documentId()).limit(500);
  if(cursor)q=q.startAfter(cursor);
  const page=await q.get();if(!page.size)break;
  rows.push(...page.docs.map(d=>d.data()));
  if(rows.length>max)throw Error('Revenue report exceeds supported size.');
  if(page.size<500)break;cursor=page.docs[page.docs.length-1];
 }
 return rows;
}
app.get('/api/admin/revenue',auth,adminOnly,async(req,res)=>{
 noStore(res);
 try{
  const month=String(req.query.month||'all');
  if(month!=='all'&&!mmRevenueMonthOK(month))return res.status(400).json({success:false,message:'Invalid report month.'});
  const [orders,reports]=await Promise.all([
   mmRevenueRead(db.collection('payment_orders').where('status','==','ACTIVE').select('status','kind','planType','amount','activatedAt','activatedAtMs','environment','currency')),
   mmRevenueRead(db.collection('admin_ad_revenue').select('month','currency','amountPaise'),1200)
  ]);
  res.json({success:true,month,currency:'INR',...mmRevenueSummarize(orders,reports,month),reportedMonths:reports.filter(a=>mmRevenueMonthOK(a.month)&&a.currency==='INR'&&Number.isSafeInteger(a.amountPaise)&&a.amountPaise>=0&&a.amountPaise<=100000000000).map(a=>({month:a.month,amountPaise:a.amountPaise})).sort((a,b)=>b.month.localeCompare(a.month)),asOf:Date.now()});
 }catch(e){console.error('Revenue:',e.message);res.status(503).json({success:false,message:'Unable to load complete revenue report. Try again or contact support.'});}
});
app.post('/api/admin/revenue/ads',auth,adminOnly,async(req,res)=>{
 noStore(res);
 const month=req.body?.month,paise=mmRevenuePaise(req.body?.amount);
 if(!mmRevenueMonthOK(month)||month>mmRevenueMonth(Date.now())||paise===null)return res.status(400).json({success:false,message:'Enter a valid month and non-negative INR amount (up to two decimals).'});
 try{
  // One record per month: a correction replaces that month's figure rather than adding it twice.
  await db.doc('admin_ad_revenue/'+month).set({month,amountPaise:paise,currency:'INR',source:'google_ad_manager_manual_report',updatedBy:req.user.uid,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  res.json({success:true,month,amountPaise:paise});
 }catch(e){console.error('Ad revenue:',e.message);res.status(503).json({success:false,message:'Unable to save reported ad revenue.'});}
});
// End revenue reporting

app.get("/api/admin/plans",auth,adminOnly,async(req,res)=>{try{res.json({success:true,plans:await plans()});}catch(e){res.status(500).json({message:e.message});}});
app.post("/api/admin/plans",auth,adminOnly,async(req,res)=>{
 try{
 const d={};for(const k of ["plan1DayPrice","plan1YearPrice"]){const n=Number(req.body[k]);if(!Number.isFinite(n)||n<1||n>100000||Math.round(n*100)/100!==n)return res.status(400).json({message:"Invalid price"});d[k]=n;}
 for(const k of ["plan1DayName","plan1YearName"])if(req.body[k])d[k]=String(req.body[k]).slice(0,60);
 await db.doc("settings/subscription").set(d,{merge:true});res.json({success:true,plans:await plans()});
 }catch(e){res.status(500).json({message:e.message});}
});

// Notification action schema: max three, preset routing, custom label.
const MM_ACTIONS=Object.freeze({
 auto:["",""],open:["OPEN APP","home"],watch:["WATCH NOW","movie"],upgrade:["UPGRADE NOW","plans"],
 explore:["EXPLORE MOVIES","search"],plans:["VIEW PLANS","plans"],update:["UPDATE APP","update"],
 learn:["LEARN MORE","learn"],reels:["WATCH REELS","reels"],subscribe:["SUBSCRIBE NOW","plans"],
 support:["HELP & SUPPORT","support"],profile:["MY SPACE","profile"]
});
function resolveNotificationActions(input,movieId="",upcoming=false){
 if(input===undefined)return undefined; // preserve legacy sender behavior
 if(!Array.isArray(input)||input.length>3)throw Error("Choose up to three action buttons");
 const movieUrl=movieId&&!upcoming?"mangaloremovies://movie/content?id="+encodeURIComponent(movieId):"";
 return input.map(item=>{
  if(!item||typeof item!=="object"||!Object.hasOwn(MM_ACTIONS,item.kind))throw Error("Invalid action type");
  const [defaultLabel,target]=MM_ACTIONS[item.kind];
  const route=target==="movie"?movieUrl:target==="learn"?movieUrl||"mangaloremovies://page/home":target?"mangaloremovies://page/"+target:movieUrl||"mangaloremovies://page/home";
  if(!route)throw Error("WATCH NOW requires available movie content");
  if(item.label!==undefined&&typeof item.label!=="string")throw Error("Invalid action label");
  const label=(item.label||"").trim()||defaultLabel||(movieUrl?"WATCH NOW":"OPEN APP");
  if(label.length>24||/[\u0000-\u001f\u007f]/.test(label))throw Error("Action label must be 1–24 characters without line breaks");
  return {label,url:route};
 });
}
function notificationActionFields(actions){
 return Array.isArray(actions)?{actionsJson:JSON.stringify(actions)}:{};
}

// Restore the preset and label from newer and legacy release jobs.
function releaseActionSpec(j){
 if(Array.isArray(j.actionSpec))return j.actionSpec;
 if(!Array.isArray(j.actions))return [{kind:"auto",label:""}];
 const routeKinds={home:"open",search:"explore",plans:"plans",update:"update",reels:"reels",support:"support",profile:"profile"};
 return j.actions.slice(0,3).map(a=>{
  const label=String(a.label||"").slice(0,24),url=String(a.url||"");
  let kind=Object.keys(MM_ACTIONS).find(k=>MM_ACTIONS[k][0]===label&&k!=="auto");
  if(!kind||!["mangaloremovies://movie/","mangaloremovies://page/"].some(x=>url.startsWith(x)))kind=url.startsWith("mangaloremovies://movie/")?"watch":(routeKinds[url.replace("mangaloremovies://page/","")]||"open");
  // Enforce the stored destination instead of trusting a custom label that
  // happens to equal a different preset.
  try{const mapped=resolveNotificationActions([{kind,label}],j.movieId,false)[0];if(mapped.url!==url)kind=url.startsWith("mangaloremovies://movie/")?"watch":(routeKinds[url.replace("mangaloremovies://page/","")]||"open");}catch(_){kind="open";}
  return {kind,label};
 });
}

const jobs=db.collection("notification_jobs");
function releaseTime(m){if(!m.scheduleDate)return 0;const v=String(m.scheduleDate);return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(v)?v:v+"+05:30");}
app.get("/api/admin/notifications/release/:id",auth,adminOnly,async(req,res)=>{
 try{
  const id=req.params.id;
  if(typeof id!=="string"||!id||id.includes("/")||id.length>200)return res.status(400).json({message:"Invalid content"});
  const snap=await jobs.doc("release_"+id).get();
  if(!snap.exists)return res.json({success:true,status:"none",actions:[{kind:"auto",label:""}]});
  const j=snap.data();
  return res.json({success:true,status:j.status,due:j.due||null,actions:releaseActionSpec(j),...(j.status==="failed"?{error:"A previous send failed; you may retry."}:{})});
 }catch(e){res.status(500).json({message:"Unable to load release notification status"});}
});
app.post("/api/admin/notifications",auth,adminOnly,async(req,res)=>{
 try{
 const id=req.body.movieId, mode=req.body.mode;
 if(typeof id!=="string"||!id||id.includes("/")||id.length>200||!["now","release","upcoming","upcoming_later","cancel_release"].includes(mode))return res.status(400).json({message:"Invalid content or mode"});
 if(mode==="cancel_release"){
  const ref=jobs.doc("release_"+id);
  const status=await db.runTransaction(async t=>{
   const old=await t.get(ref);if(!old.exists)return "none";
   const st=old.data().status;
   if(st==="sent"||st==="sending")throw Error("Notification already sent or processing; it cannot be cancelled.");
   if(st==="cancelled")return st;
   t.update(ref,{status:"cancelled",cancelledAt:Date.now(),due:admin.firestore.FieldValue.delete()});
   return "cancelled";
  });
  return res.json({success:true,status,message:"Release notification disabled"});
 }
 const m=(await db.collection("movies").doc(id).get()).data();if(!m)return res.status(404).json({message:"Content not found"});
 const release=releaseTime(m);if(!Number.isFinite(release))return res.status(400).json({message:"Invalid release date"});
 if(mode==="now"&&release>Date.now())return res.status(400).json({message:"Content is not available yet"});
 const upcoming=mode.startsWith("upcoming");
 const due=mode==="upcoming_later"?Date.parse(String(req.body.schedule)+"+05:30"):upcoming?Date.now():Math.max(Date.now(),release);
 if(upcoming&&(!Number.isFinite(due)||release<=due||(mode==="upcoming_later"&&due<=Date.now())))return res.status(400).json({message:"Choose an announcement time before the future release"});

 const actions=resolveNotificationActions(req.body.actions,id,upcoming);
 const ref=mode==="release"?jobs.doc("release_"+id):jobs.doc();
 await db.runTransaction(async t=>{const old=await t.get(ref);if(old.exists&&["sent","sending"].includes(old.data().status))throw Error("Release notification already sent or processing");t.set(ref,{movieId:id,due,upcoming,status:"pending",createdAt:Date.now(),...(actions===undefined?{}:{actions,actionSpec:req.body.actions.map(a=>({kind:a.kind,label:(a.label||"").trim()}))})});});
 res.json({success:true,message:"Notification queued",jobId:ref.id});
 }catch(e){res.status(400).json({message:e.message});}
});
app.post("/api/admin/messages",auth,adminOnly,async(req,res)=>{
 try{
 const {kind,title,body,imageUrl="",mode,schedule,movieId="",imageDelivery="app"}=req.body||{};
 if(!["app","system"].includes(imageDelivery)||typeof movieId!=="string"||movieId.includes("/")||movieId.length>200)return res.status(400).json({message:"Invalid destination or delivery"});
 let watchUrl="";if(movieId){const m=(await db.collection("movies").doc(movieId).get()).data();if(!m)return res.status(400).json({message:"Movie not found"});if(releaseTime(m)>Date.now())return res.status(400).json({message:"Movie not available"});watchUrl="mangaloremovies://movie/content?id="+encodeURIComponent(movieId);}
 if(imageDelivery==="system"&&movieId)return res.status(400).json({message:"Use app delivery for Watch Now"});
 if(!["Announcement","Subscription offer","Maintenance alert","Festival wishes"].includes(kind)||typeof title!=="string"||!title.trim()||title.length>100||typeof body!=="string"||!body.trim()||body.length>500||!["now","later"].includes(mode)||typeof imageUrl!=="string"||imageUrl.length>1000)return res.status(400).json({message:"Invalid message"});
 if(imageUrl){let u;try{u=new URL(imageUrl);}catch{return res.status(400).json({message:"Invalid image URL"});}if(u.protocol!=="https:"||u.username||u.password)return res.status(400).json({message:"Use a public HTTPS image URL"});}
 let actions;try{actions=resolveNotificationActions(req.body.actions,movieId,false);}catch(e){return res.status(400).json({message:e.message});}
 if(imageDelivery==="system"&&actions?.length)return res.status(400).json({message:"Choose app notification delivery when using action buttons"});
 const due=mode==="now"?Date.now():Date.parse(String(schedule)+"+05:30");
 if(!Number.isFinite(due)||(mode==="later"&&due<=Date.now()))return res.status(400).json({message:"Choose a future IST time"});
 const ref=jobs.doc();await ref.set({type:"custom",kind,title:title.trim(),body:body.trim(),imageUrl,watchUrl,imageDelivery,due,status:"pending",createdAt:Date.now(),createdBy:req.user.uid,...(actions===undefined?{}:{actions})});
 res.json({success:true,jobId:ref.id});
 if(mode==="now")void dispatchNotifications();
 }catch(e){console.error("Custom message:",e.message);res.status(500).json({message:"Unable to queue message"});}
});

let polling=false;
async function dispatchNotifications(){
 if(polling)return;polling=true;
 try{
 const q=await jobs.where("due","<=",Date.now()).orderBy("due").limit(100).get();
 for(const d of q.docs){
 if(d.data().status!=="pending")continue;
 const claimed=await db.runTransaction(async t=>{const x=await t.get(d.ref);if(!x.exists||x.data().status!=="pending")return false;t.update(d.ref,{status:"sending"});return true;});
 if(!claimed)continue;
 try{
 if(d.data().type==="custom"){
 const j=d.data();
 const payload={topic:"mangalore_movies_all",android:{priority:"high",ttl:3600000},data:{title:j.title,body:j.body,imageUrl:j.imageUrl||"",watchUrl:j.watchUrl||"",notificationId:d.id,...notificationActionFields(j.actions)}};
 if(j.imageDelivery==="system"&&j.imageUrl){payload.notification={title:j.title,body:j.body};payload.android.notification={imageUrl:j.imageUrl,channelId:"mangalore_movies_updates",tag:d.id};}
 const messageId=await admin.messaging().send(payload);
 await d.ref.update({status:"sent",messageId,sentAt:Date.now(),due:admin.firestore.FieldValue.delete()});continue;
 }
 const id=d.data().movieId,m=(await db.collection("movies").doc(id).get()).data();
 if(!m){await d.ref.delete();continue;}
 const release=releaseTime(m);if(!Number.isFinite(release))throw Error("Invalid release date");
 if(d.data().upcoming&&release<=Date.now())throw Error("Upcoming announcement expired");
 if(!d.data().upcoming&&release>Date.now()){await d.ref.update({status:"pending",due:release});continue;}
 const slug=String(m.title||"movie").trim().replace(/\s+/g,"-").toLowerCase()||"movie";
 const watchUrl="mangaloremovies://movie/"+encodeURIComponent(slug)+"?id="+encodeURIComponent(id);
 const imageUrl=[m.trailerThumb,m.tuluImg,m.tvSliderImg].find(x=>typeof x==="string"&&x.startsWith("https://"))||"";
 const messageId=await admin.messaging().send({topic:"mangalore_movies_all",android:{priority:"high",ttl:3600000},data:{title:String(m.title||"Mangalore Movies"),body:d.data().upcoming?"Coming soon! Release: "+new Intl.DateTimeFormat("en-IN",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Kolkata"}).format(release)+" IST":"Now available! Watch on Mangalore Movies.",imageUrl,watchUrl:d.data().upcoming?"":watchUrl,notificationId:d.id,...notificationActionFields(d.data().actions)}});
 await d.ref.update({status:"sent",messageId,sentAt:Date.now(),due:admin.firestore.FieldValue.delete()});
 }catch(e){await d.ref.update({status:"failed",error:String(e.message).slice(0,500),due:admin.firestore.FieldValue.delete()});}
 }
 }catch(e){console.error("Notification dispatch:",e.message);}finally{polling=false;}
}
setInterval(dispatchNotifications,30000);
dispatchNotifications();


const tickets=db.collection("support_tickets"), devices=db.collection("support_devices");
const wrap=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){console.error("Support:",e.message);res.status(400).json({message:"Support request failed"});}};
const clean=(v,n)=>typeof v==="string"?v.trim().slice(0,n):"";
const visible=t=>t.status!=="closed"&&!t.closedAt;
async function telegram(text){
 if(!process.env.TELEGRAM_BOT_TOKEN||!process.env.TELEGRAM_ADMIN_CHAT_ID)throw Error("Telegram not configured");
 const r=await fetch("https://api.telegram.org/bot"+process.env.TELEGRAM_BOT_TOKEN+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:process.env.TELEGRAM_ADMIN_CHAT_ID,text}),signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error("Telegram delivery failed");
}
async function emailReply(email){
 if(!email||!/^[^\r\n]+@[^\r\n]+$/.test(email)||!process.env.GMAIL_REFRESH_TOKEN)return;
 const r=await fetch("https://oauth2.googleapis.com/token",{method:"POST",body:new URLSearchParams({client_id:process.env.GMAIL_CLIENT_ID,client_secret:process.env.GMAIL_CLIENT_SECRET,refresh_token:process.env.GMAIL_REFRESH_TOKEN,grant_type:"refresh_token"}),signal:AbortSignal.timeout(10000)});
 const d=await r.json();if(!r.ok)throw Error("Gmail authorization failed");
 const raw=Buffer.from("To: "+email+"\r\nSubject: Mangalore Movies support reply\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nYou have a new support reply. Open Help & Support in the app.").toString("base64url");
 const sent=await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send",{method:"POST",headers:{Authorization:"Bearer "+d.access_token,"Content-Type":"application/json"},body:JSON.stringify({raw}),signal:AbortSignal.timeout(10000)});if(!sent.ok)throw Error("Email delivery failed");
}
app.post("/api/support/device",auth,wrap(async(req,res)=>{
 const token=clean(req.body.token,4096);if(!token) return res.sendStatus(400);
 await devices.doc(crypto.createHash("sha256").update(token).digest("hex")).set({uid:req.user.uid,token,updated:Date.now()});res.json({success:true});
}));
app.post("/api/support/tickets",auth,wrap(async(req,res)=>{
 const category=clean(req.body.category,80),text=clean(req.body.text,3000);if(!category||!text)return res.sendStatus(400);
 const sale={};if(category==="Sell Your Content"){for(const key of ["producer", "company", "mobile", "whatsapp", "email", "movie", "contentType", "language", "genre", "year", "duration", "price", "trailer", "screener", "rights"])sale[key]=clean(req.body.sale?.[key],300);sale.mobile=sale.mobile.replace(/[\s()-]/g,"");if(!sale.producer||!sale.movie||!/^\+?[0-9]{10,15}$/.test(sale.mobile))return res.status(400).json({message:"Producer, movie and valid mobile required"});}
 const ref=await db.runTransaction(async tx=>{const counter=db.doc("support_meta/ticket_counter");const snap=await tx.get(counter);const n=Math.max(10000,Number(snap.data()?.last)||0)+1;const ref=tickets.doc(String(n));const existing=await tx.get(ref);if(existing.exists)throw Error("Ticket counter conflict");tx.set(counter,{last:n});tx.set(ref,{sale,uid:req.user.uid,email:req.user.email||"",category,status:"open",created:Date.now(),telegramStatus:"pending",messages:[{role:"user",text},{role:"admin",text:"Thank you. Our support team will reply soon."}]});return ref;});
 res.json({id:ref.id});void deliverTicket(ref).catch(e=>console.error("Ticket delivery:",e.message));
}));
app.get("/api/support/tickets",auth,wrap(async(req,res)=>{
 const q=await tickets.where("uid","==",req.user.uid).get();res.json(q.docs.filter(d=>visible(d.data())).map(d=>({id:d.id,...d.data()})));
}));
app.get("/api/admin/support",auth,adminOnly,wrap(async(req,res)=>{
 const q=await tickets.limit(500).get();res.json(q.docs.map(d=>({id:d.id,...d.data()})));
}));
async function supportReply(id,text,close,updateId){
 if(!/^[A-Za-z0-9_-]{1,100}$/.test(id))throw Error("Invalid ticket");
 const ref=tickets.doc(id);
 const t=await db.runTransaction(async tx=>{const d=(await tx.get(ref)).data();if(!d)throw Error("Ticket not found"); if(updateId&&d.telegramUpdates?.includes(updateId))return null; if(d.status!=="open")throw Error("Ticket already closed"); if(!Array.isArray(d.messages))throw Error("Invalid ticket messages"); if(!close&&d.messages.length>=100)throw Error("Ticket message limit reached");
 tx.update(ref,{...(updateId?{telegramUpdates:admin.firestore.FieldValue.arrayUnion(updateId)}:{}),messages:[...d.messages,{role:"admin",text:close?"Ticket closed.":text}],...(close?{status:"closed",closedAt:Date.now()}:{})});return d;});
 if(!t)return;
 const q=await devices.where("uid","==",t.uid).get();
 await Promise.allSettled(q.docs.map(d=>admin.messaging().send({token:d.data().token,android:{priority:"high",ttl:3600000},data:{title:"Mangalore Movies Support",body:"Open the app to view your ticket.",watchUrl:"mangaloremovies://support/"+id,ownerUid:t.uid,notificationId:crypto.randomUUID()}})));
 void emailReply(t.email).catch(e=>console.error(e.message));
}
app.post("/api/admin/support/:id",auth,adminOnly,wrap(async(req,res)=>{
 const text=clean(req.body.text,3000),close=req.body.close===true;if(!close&&!text)return res.sendStatus(400);
 await supportReply(req.params.id,text,close);res.json({success:true});
}));
app.post("/api/support/telegram",async(req,res)=>{
 if(!process.env.TELEGRAM_WEBHOOK_SECRET||req.get("X-Telegram-Bot-Api-Secret-Token")!==process.env.TELEGRAM_WEBHOOK_SECRET)return res.sendStatus(403);
 const m=req.body.message;
 if(!m)return res.sendStatus(200);
 if(String(m.chat?.id)!==String(process.env.TELEGRAM_ADMIN_CHAT_ID||"").trim()||m.chat?.type!=="private")return res.sendStatus(200);
 const command=String(m.text||"").trim();
 const short=command.match(/^\/(reply|close)_(\d+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/);
 const match=short||command.match(/^\/(reply_ticket|replay_ticekts|reply_tickets|close_ticket|reply|close|ticket)(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]+)(?:\s+([\s\S]+))?$/);
 let response;
 try{
 if(/^\/open_tickets(?:@[A-Za-z0-9_]+)?$/.test(String(m.text||"").trim())){const q=await tickets.where("status","==","open").limit(30).get();response=q.docs.map(d=>d.id+" — "+d.data().category).join("\n")||"No open tickets";}
 else if(match?.[1]==="ticket"){const d=await tickets.doc(match[2]).get();response=d.exists?(d.id+" — "+d.data().status+"\n"+d.data().category+"\n"+(d.data().messages||[]).map(x=>x.role+": "+x.text).join("\n")).slice(0,3900):"Ticket not found";}
 else if(!match||(!match[1].startsWith("close")&&!clean(match[3],3000)))response="Use /reply_10001 message or /close_10001";
 else {
 await supportReply(match[2],clean(match[3],3000),match[1].startsWith("close"),String(req.body.update_id));
 response=(match[1].startsWith("close")?"Ticket closed successfully":"Reply saved successfully")+"\n"+match[2];
 }
 }catch(e){console.error("Telegram support:",e.message);response="Unable to process ticket: "+e.message;}
 res.sendStatus(200);
 try{await telegram(response);}catch(e){console.error("Telegram confirmation:",e.message);}
});
async function deliverTicket(ref){const claimed=await db.runTransaction(async tx=>{const d=(await tx.get(ref)).data();if(!d||d.telegramStatus==="sent"||(d.telegramLease||0)>Date.now())return null;tx.update(ref,{telegramLease:Date.now()+120000});return d;});if(!claimed)return;try{await telegram(ref.id+"\n"+claimed.category+"\n"+claimed.messages[0].text.slice(0,1500)+"\n"+Object.entries(claimed.sale||{}).map(([k,v])=>k+": "+v).join("\n").slice(0,1800)+"\n/reply_"+ref.id+" your message\n/close_"+ref.id);await ref.update({telegramStatus:"sent",telegramLease:0});}catch(e){await ref.update({telegramStatus:"pending",telegramLease:Date.now()+60000});throw e;}}
let supportRetry=false;setInterval(async()=>{if(supportRetry)return;supportRetry=true;try{const q=await tickets.where("telegramStatus","==","pending").limit(30).get();await Promise.allSettled(q.docs.map(d=>deliverTicket(d.ref)));}catch(e){console.error("Support retry:",e.message);}finally{supportRetry=false;}},60000);


app.post("/api/download/authorize",auth,wrap(async(req,res)=>{
 const id=clean(req.body.movieId,100);if(!/^[A-Za-z0-9_-]+$/.test(id))return res.sendStatus(400);
 const m=(await db.collection("movies").doc(id).get()).data();
 const now=Date.now();if(!m||rentals.managed(m)||m.downloadEnabled!==true||m.isSeries||!Number.isFinite(releaseTime(m))||releaseTime(m)>now)return res.sendStatus(403);
 const url=String(m.downloadUrl||"");let u;try{u=new URL(url)}catch{return res.sendStatus(400)}
 if(u.protocol!=="https:"||u.username||u.password||! /\.(mp4|m3u8)$/i.test(u.pathname))return res.sendStatus(400);
 let expiry=now+7*86400000;
 if(m.isPremium!==false){const d=(await db.doc("users/"+req.user.uid).get()).data()||{};const start=typeof d.premiumStart==="number"?d.premiumStart:(d.premiumStart?.toMillis?.()||0);const end=Number(d.premiumExpiry)||start+(d.planType==="1_year"?365:30)*86400000;if(d.status!=="active"||end<=now)return res.sendStatus(403);expiry=Math.min(expiry,end);}
 res.json({id,uid:req.user.uid,title:String(m.title||"Movie"),url,expiry,issued:now});
}));


app.post("/api/order-summary/:id",async(req,res)=>{
 try{
 const id=req.params.id, session=req.body.session;
 if(!/^MM_[a-f0-9]{32}$/.test(id)||typeof session!=="string"||session.length>4096)return res.sendStatus(400);
 const o=(await db.doc("payment_orders/"+id).get()).data();
 if(!o||o.sessionHash!==crypto.createHash("sha256").update(session).digest("hex"))return res.status(403).json({message:"Please start a new payment from the app."});
 res.set("Cache-Control","no-store").json(o.kind==="rental"?{success:true,kind:"rental",amount:o.amount,title:o.movieTitle,hours:o.hours,environment:env}:{success:true,amount:o.amount,planType:o.planType});
 }catch(e){res.status(500).json({message:"Order details unavailable"});}
});
const shareBase="https://mangaloremovies.online";
const apkDownload="https://mangaloremovesautoupdate.netlify.app/downloads/MANGALORE_MOVIES.apk";
app.get("/get-app",(req,res)=>{res.set("Cache-Control","no-store");res.redirect(302,apkDownload);});
const esc=v=>String(v||"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
app.get(["/share/:id","/movie/:slug/:id"],async(req,res)=>{
 try{
 const id=req.params.id;if(!/^[A-Za-z0-9_-]{1,128}$/.test(id))return res.sendStatus(404);
 const m=(await db.doc("movies/"+id).get()).data();
 if(!m||!Number.isFinite(releaseTime(m))||releaseTime(m)>Date.now())return res.sendStatus(404);
 const title=esc(m.title||"Movie"), img=esc([m.tuluImg,m.trailerThumb,m.tvSliderImg,m.bgImg,m.posterImg].find(v=>typeof v==="string"&&/^https:\/\//i.test(v))||"");
 const slug=String(m.title||"Movie").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"-").replace(/^-+|-+$/g,"")||"movie";
 const link=shareBase+"/movie/"+encodeURIComponent(slug)+"/"+id;
 const deep="intent://movie/content?id="+id+"#Intent;scheme=mangaloremovies;S.browser_fallback_url="+encodeURIComponent(link+"?install=1")+";end";
 const download=apkDownload;
 const description=esc(String(m.desc||m.description||"Watch exclusively on Mangalore Movies.").slice(0,300));
 const install=req.query.install==="1";
 res.set("Cache-Control","no-store").type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | Mangalore Movies</title><meta property="og:type" content="website"><meta property="og:site_name" content="Mangalore Movies"><meta property="og:title" content="Watch ${title} on Mangalore Movies"><meta property="og:description" content="${description}"><meta property="og:image" content="${img}"><meta property="og:url" content="${link}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="Watch ${title} on Mangalore Movies"><meta name="twitter:description" content="${description}"><meta name="twitter:image" content="${img}"><link rel="canonical" href="${link}"></head><body style="background:#101522;color:white;font:16px system-ui;text-align:center;padding:24px"><main style="max-width:560px;margin:auto"><h2>Mangalore Movies</h2><img src="${img}" style="width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:12px"><h1>${title}</h1><p>${description}</p>${install?'<p>Please install Mangalore Movies to watch this movie.</p>':''}<a style="display:block;background:#1769e8;color:white;padding:15px;border-radius:10px;text-decoration:none" href="${install?download:deep}">${install?"Get App (APK)":"Open Movie in App"}</a><p><a id="download" style="color:#82b8ff" href="${download}">Download App (APK)</a></p></main></body></html>`);
 }catch(e){res.sendStatus(503);}
});
app.get("/.well-known/assetlinks.json",(req,res)=>{
 const fingerprints=(process.env.ANDROID_SHA256_FINGERPRINTS||"").split(",").map(x=>x.trim()).filter(x=>/^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/.test(x));
 res.json(fingerprints.length?[{relation:["delegate_permission/common.handle_all_urls"],target:{namespace:"android_app",package_name:"com.mangaloremovies.app",sha256_cert_fingerprints:fingerprints}}]:[]);
});

// Mobile slot: one server-side session per Firebase account.
const mobileHash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)?crypto.createHash('sha256').update(s).digest('hex'):null;
// Fast login: verify the Firebase Google account, check contact details and
// check/claim the existing mobile session in one server-side transaction.
// No new user record or subscription is created by this endpoint.
app.post("/api/auth/bootstrap", auth, async (req, res) => {
 noStore(res);
 const hash = mobileHash(req.body?.secret);
 const claim = req.body?.claim;
 if (!hash || typeof claim !== "boolean") return res.status(400).json({message:"Invalid device verification request."});
 try {
  // The middleware already verified the Firebase token. Reject non-Google
  // sign-in before any database read. The current Auth user still must pass
  // all original checks before the transaction can return data or write.
  if (req.user.firebase?.sign_in_provider !== "google.com")
   return res.status(403).json({message:"Verify your Google account first."});
  const profileRef = db.doc("users/" + req.user.uid);
  const sessionRef = db.doc("mobile_sessions/" + req.user.uid);
  const result = await db.runTransaction(async t => {
   // Read the current Auth record and required Firestore docs concurrently.
   // A returning device's two documents are batched in the same transaction.
   const [user, snapshots] = await Promise.all([
    admin.auth().getUser(req.user.uid),
    claim ? t.get(profileRef).then(profile => [profile, null]) : t.getAll(profileRef, sessionRef)
   ]);
   if (user.disabled || reservedAccount(user) || !user.emailVerified || !googleProvider(user) ||
       normalizeEmail(googleProvider(user)?.email) !== normalizeEmail(user.email))
    return {denied:true};
   const [profile, session] = snapshots;
   const data = profile.data() || {};
   const mobile = validContact(data.mobile);
   // All reads precede writes. Do not replace another device if the
   // subscriber still needs to complete their contact details.
   if (profile.exists) {
    const changes = {};
    if (data.email !== user.email) changes.email = user.email;
    if (user.displayName && data.name !== user.displayName) changes.name = user.displayName;
    if (Object.keys(changes).length) t.update(profileRef, changes);
   }
   if (!mobile) return {mobile:"",requiresMobile:true};
   if (claim) {
    const name = String(req.body.name || "Android mobile").slice(0,100);
    t.set(sessionRef,{hash,name,loginAt:Date.now()});
    return {mobile,requiresMobile:false,session:{active:true,name}};
   }
   const existing = session?.data();
   const active = !!existing && existing.hash === hash;
   return {mobile,requiresMobile:false,session:{active,name:active?existing.name:null}};
  });
  if (result.denied) return res.status(403).json({message:"Verify your Google account first."});
  return res.json({ok:true,...result});
 } catch (_) { return res.status(503).json({message:"Unable to verify your account or device. Please retry."}); }
});
app.post('/api/session/claim',auth,async(req,res)=>{try{const hash=mobileHash(req.body.secret);if(!hash)return res.sendStatus(400);const name=String(req.body.name||'Android mobile').slice(0,100);await db.collection('mobile_sessions').doc(req.user.uid).set({hash,name,loginAt:Date.now()});res.json({active:true,name});}catch(e){res.sendStatus(503);}});
app.post('/api/session/check',auth,async(req,res)=>{try{const hash=mobileHash(req.body.secret);if(!hash)return res.sendStatus(400);const d=(await db.collection('mobile_sessions').doc(req.user.uid).get()).data();res.set('Cache-Control','no-store').json({active:!!d&&d.hash===hash,name:d?.hash===hash?d.name:null,loginAt:d?.hash===hash?d.loginAt:null});}catch(e){res.sendStatus(503);}});
rentals.install({app,db,admin,auth,adminOnly,cf,env,verify,releaseTime});
app.listen(process.env.PORT||3000,()=>console.log("Mangalore Movies backend started"));
