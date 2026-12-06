const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const crypto = require("crypto");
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
 const price=(v,f)=>{const n=Number(v??f);if(!Number.isFinite(n)||n<1||n>100000||Math.round(n*100)/100!==n)throw new Error("Invalid subscription price in Firebase");return n;};
 return {plan1DayName:d.plan1DayName||"Monthly Plan",plan1DayPrice:price(d.plan1DayPrice,25),plan1YearName:d.plan1YearName||"Yearly Plan",plan1YearPrice:price(d.plan1YearPrice,99)};
}
async function verify(id){
 if(typeof id!=="string"||!/^[A-Za-z0-9_-]{1,64}$/.test(id))throw new Error("Invalid order ID");
 const ref=db.doc("payment_orders/"+id);
 const snap=await ref.get();if(!snap.exists)throw new Error("Order not recorded by updated backend; contact support for older payments.");
 const o=snap.data();
 if(o.status==="ACTIVE")return;
 const c=await cf("/orders/"+encodeURIComponent(id));
 if(c.order_status!=="PAID"||c.order_currency!=="INR"||Number(c.order_amount)!==o.amount)throw new Error("Payment not confirmed or amount mismatch");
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
app.post("/api/create-order",auth,async(req,res)=>{
 try{
 const plan=req.body.planType||req.body.plan;
 if(!["1_day","monthly","1_year"].includes(plan))return res.status(400).json({message:"Select a valid subscription plan"});
 const p=await plans(),year=plan==="1_year",amount=year?p.plan1YearPrice:p.plan1DayPrice;
 const profile=(await db.doc("users/"+req.user.uid).get()).data()||{};
 const phone=String(req.body.customer_details?.customer_phone||profile.mobile||"").replace(/\D/g,"").replace(/^91(?=\d{10}$)/,"");
 if(!/^\d{10}$/.test(phone))return res.status(400).json({message:"Enter a valid 10-digit mobile number"});
 const id="MM_"+crypto.randomBytes(16).toString("hex");
 const ref=db.doc("payment_orders/"+id);
 await ref.set({uid:req.user.uid,planType:plan,amount,days:year?365:30,status:"PENDING",createdAt:admin.firestore.FieldValue.serverTimestamp()});
 const page=process.env.PAYMENT_PAGE_URL||"https://mangaloretv.netlify.app/payment.html";
 const url=page+(page.includes("?")?"&":"?")+"order_id="+id;
 const backend=(process.env.PUBLIC_BACKEND_URL||process.env.RENDER_EXTERNAL_URL||"").replace(/\/$/,"");
 const c=await cf("/orders",{order_id:id,order_amount:amount,order_currency:"INR",customer_details:{customer_id:req.user.uid,customer_phone:phone,...(req.user.email?{customer_email:req.user.email}:{})},order_meta:{return_url:url,...(backend?{notify_url:backend+"/api/webhook/cashfree"}:{})}});
 if(!c.payment_session_id)throw Error("Cashfree session missing");
 res.json({...c,success:true,order_id:id,order_amount:amount,amount,planType:plan});
 }catch(e){console.error("Create order:",e.message);res.status(502).json({success:false,message:e.message});}
});
app.post("/api/verify-payment",async(req,res)=>{
 try{await verify(req.body.order_id);res.json({success:true,message:"Premium activated successfully"});}
 catch(e){res.status(400).json({success:false,message:e.message});}
});
function adminOnly(req,res,next){
 const emails=(process.env.ADMIN_EMAILS||"").toLowerCase().split(",").map(x=>x.trim());
 if(req.user.email_verified&&req.user.email&&emails.includes(req.user.email.toLowerCase()))return next();
 res.sendStatus(403);
}
app.get("/api/admin/plans",auth,adminOnly,async(req,res)=>{try{res.json({success:true,plans:await plans()});}catch(e){res.status(500).json({message:e.message});}});
app.post("/api/admin/plans",auth,adminOnly,async(req,res)=>{
 try{
 const d={};for(const k of ["plan1DayPrice","plan1YearPrice"]){const n=Number(req.body[k]);if(!Number.isFinite(n)||n<1||n>100000||Math.round(n*100)/100!==n)return res.status(400).json({message:"Invalid price"});d[k]=n;}
 for(const k of ["plan1DayName","plan1YearName"])if(req.body[k])d[k]=String(req.body[k]).slice(0,60);
 await db.doc("settings/subscription").set(d,{merge:true});res.json({success:true,plans:await plans()});
 }catch(e){res.status(500).json({message:e.message});}
});
app.listen(process.env.PORT||3000,()=>console.log("Mangalore Movies backend started"));
