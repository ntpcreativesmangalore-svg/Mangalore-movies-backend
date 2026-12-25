// Movie rentals are separate from subscriptions. Only verified server payments grant access.
const crypto=require('node:crypto');
const MODES=new Set(['standard','rent_only','rent_or_subscription']);
const STREAMS=['videoUrl','video1080','video720','video480'];
const MEDIA=[...STREAMS,'sources','downloadUrl','episodes'];
const idOK=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
const key=(uid,id)=>crypto.createHash('sha256').update(uid+'\0'+id).digest('hex');
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
const mode=m=>MODES.has(m?.rentalMode)?m.rentalMode:'standard';
const managed=m=>m?.rentalManaged===true||mode(m)!=='standard';
const enabled=()=>process.env.MM_RENTALS_ENABLED==='true';
const error=(status,message)=>Object.assign(new Error(message),{status});
function offer(m){
 const price=Number(m?.rentalPrice),hours=Number(m?.rentalHours);
 if(mode(m)==='standard'||!Number.isFinite(price)||price<1||price>100000||Math.round(price*100)/100!==price||!Number.isInteger(hours)||hours<1||hours>720)return null;
 return {price,hours};
}
function expiry(d){
 const start=typeof d?.premiumStart==='number'?d.premiumStart:(d?.premiumStart?.toMillis?.()||0);
 return d?.status==='active'?(Number(d.premiumExpiry)||start+(d.planType==='1_year'?365:30)*86400000):0;
}
function entitlement(m,r,u,now){
 if(!managed(m)||m.isSeries===true)return {allowed:false,accessType:'none'};
 if(Number(r?.expiresAt)>now)return {allowed:true,accessType:'rental',expiresAt:Number(r.expiresAt)};
 if(mode(m)!=='rent_only'&&expiry(u)>now)return {allowed:true,accessType:'subscription',expiresAt:expiry(u)};
 if(mode(m)==='standard'&&m.isPremium===false)return {allowed:true,accessType:'free',expiresAt:null};
 return {allowed:false,accessType:'none',expiresAt:null};
}
function https(v){
 if(typeof v!=='string'||!v.trim())return '';
 if(v.length>4000)throw error(400,'Video URL is too long.');
 let u;try{u=new URL(v.trim())}catch{throw error(400,'Enter a valid HTTPS video URL.');}
 if(u.protocol!=='https:'||u.username||u.password)throw error(400,'Use HTTPS video URLs.');
 return u.href;
}
function privateMedia(m){
 const src=Array.isArray(m.sources)?m.sources:[];
 if(src.length>30)throw error(400,'Too many video sources.');
 const sources=src.map(s=>({language:String(s?.language||'Default').slice(0,100),...Object.fromEntries(STREAMS.map(k=>[k,https(s?.[k])]))})).filter(s=>STREAMS.some(k=>s[k]));
 const fallback=Object.fromEntries(STREAMS.map(k=>[k,https(m[k])||sources[0]?.[k]||'']));
 if(!sources.length&&!STREAMS.some(k=>fallback[k]))throw error(400,'Enter at least one movie video URL.');
 return {...fallback,sources};
}
// Offline downloads for verified managed titles use only private HTTPS HLS
// sources. No playback URL or authorization is written to public Firestore.
function downloadOptions(media){
 const options=[],seen=new Set();
 for(const source of [...media.sources,media]){
  for(const [field,quality] of [['video720','720p'],['video480','480p'],['video1080','1080p'],['videoUrl','Auto']]){
   const url=source[field];
   if(!url||seen.has(url))continue;
   const parsed=new URL(url);
   if(parsed.protocol!=='https:'||! /\.m3u8$/i.test(parsed.pathname))continue;
   seen.add(url);options.push({label:String(source.language||'Default').slice(0,100)+' '+quality,url});
  }
 }
 return options;
}
function publicMovie(m,selection){
 // Whitelist catalogue fields; never allow playback sources to reach public Firestore.
 const fields=['title','desc','scheduleDate','actionLink','actionLinkedContent','trailerUrl','trailerThumb','skipStart','skipEnd','skipOffset','posterImg','tuluImg','category','inSlider','sliderTag','tvSliderImg','bgImg','logoImg','meta'];
 const out=Object.fromEntries(fields.filter(k=>m[k]!==undefined).map(k=>[k,m[k]]));
 if(typeof out.title!=='string'||!out.title.trim()||out.title.length>300)throw error(400,'Enter movie title.');
 if(m.isSeries===true)throw error(400,'Rental access is available for individual movies only.');
 if(selection.mode!=='standard'&&!offer({rentalMode:selection.mode,rentalPrice:selection.price,rentalHours:selection.hours}))throw error(400,'Enter a price of ₹1–₹100,000 and a duration of 1–720 whole hours.');
 return {...out,isSeries:false,isPremium:selection.mode==='standard'?m.isPremium!==false:true,rentalManaged:true,rentalMode:selection.mode,rentalPrice:selection.mode==='standard'?0:Number(selection.price),rentalHours:selection.mode==='standard'?0:Number(selection.hours),...Object.fromEntries(STREAMS.map(k=>[k,''])),sources:[],episodes:[],downloadEnabled:false,downloadUrl:''};
}
async function activate(db,ref,now,stamp){
 return db.runTransaction(async t=>{
  const o=(await t.get(ref)).data();
  if(!o||o.kind!=='rental'||!idOK(o.movieId)||typeof o.uid!=='string'||!offer({rentalMode:'rent_only',rentalPrice:o.amount,rentalHours:o.hours}))throw error(400,'Invalid rental order.');
  if(o.status==='ACTIVE')return {kind:'rental',movieId:o.movieId,expiresAt:o.rentalExpiry};
  const grant=db.doc('movie_rentals/'+key(o.uid,o.movieId)),old=(await t.get(grant)).data()||{};
  const expiresAt=Math.max(now,Number(old.expiresAt)||0)+o.hours*3600000;
  t.set(grant,{uid:o.uid,movieId:o.movieId,movieTitle:o.movieTitle,customerEmail:o.customerEmail||'',amount:o.amount,hours:o.hours,activatedAt:now,expiresAt,lastOrderId:ref.id},{merge:true});
  t.set(ref,{status:'ACTIVE',rentalExpiry:expiresAt,activatedAt:stamp,activatedAtMs:now},{merge:true});
  return {kind:'rental',movieId:o.movieId,expiresAt};
 });
}
function install({app,db,admin,auth,adminOnly,cf,env,verify,releaseTime}){
 const stamp=()=>admin.firestore.FieldValue.serverTimestamp();
 const guarded=fn=>async(req,res)=>{res.set('Cache-Control','no-store');try{await fn(req,res)}catch(e){if(!e.status)console.error('Rental:',e.message);res.status(e.status||503).json({success:false,message:e.status?e.message:'Rental service unavailable. Please retry.'});}};
 async function checkDevice(req){
  if(req.user.firebase?.sign_in_provider!=='google.com'||typeof req.body.secret!=='string'||! /^[a-f0-9]{64}$/.test(req.body.secret))throw error(403,'Sign in again to use movie rentals.');
  const session=(await db.doc('mobile_sessions/'+req.user.uid).get()).data();
  if(!session||session.hash!==sha(req.body.secret))throw error(403,'This mobile session was replaced. Sign in again.');
 }
 async function state(req){
  const id=req.body.movieId;if(!idOK(id))throw error(400,'Invalid movie.');
  await checkDevice(req);
  const uid=req.user.uid;
  const [m,r,u]=await Promise.all([db.doc('movies/'+id).get(),db.doc('movie_rentals/'+key(uid,id)).get(),db.doc('users/'+uid).get()]);
  const movie=m.data(),now=Date.now(),profile=u.data()||{};
  if(!movie||!managed(movie)||!Number.isFinite(releaseTime(movie))||releaseTime(movie)>now)throw error(404,'Movie unavailable.');
  return {id,movie,profile,now,...entitlement(movie,r.data(),profile,now)};
 }
 function response(s){return {success:true,allowed:s.allowed,accessType:s.accessType,expiresAt:s.expiresAt,serverNow:s.now,mode:mode(s.movie),offer:enabled()?offer(s.movie):null};}
 app.post('/api/rent/status',auth,guarded(async(req,res)=>res.json(response(await state(req)))));
 app.post('/api/rent/access',auth,guarded(async(req,res)=>{
  const s=await state(req);if(!s.allowed)return res.status(403).json(response(s));
  const media=(await db.doc('movie_rental_sources/'+s.id).get()).data();
  if(!media)throw error(503,'Movie playback is temporarily unavailable.');
  res.json({...response(s),media:privateMedia(media)});
 }));
 app.post('/api/rent/download',auth,guarded(async(req,res)=>{
  const s=await state(req);
  // Rent-only still requires a paid rental, even for active subscribers.
  // Free access alone does not grant an offline copy.
  if(!s.allowed||!['rental','subscription'].includes(s.accessType))throw error(403,'Active rental or eligible subscription required.');
  const media=(await db.doc('movie_rental_sources/'+s.id).get()).data();
  if(!media)throw error(503,'Movie downloads are temporarily unavailable.');
  const options=downloadOptions(privateMedia(media));
  if(!options.length)throw error(409,'No downloadable HTTPS HLS source is available for this movie.');
  const now=Date.now();
  // A rental download lasts only for the remaining paid window. Ordinary
  // subscription downloads retain their existing seven-day maximum.
  const expiresAt=s.accessType==='rental'?s.expiresAt:Math.min(s.expiresAt,now+7*86400000);
  if(!Number.isFinite(expiresAt)||expiresAt<=now)throw error(403,'Movie access has expired.');
  res.json({success:true,uid:req.user.uid,movieId:s.id,title:String(s.movie.title||'Movie').slice(0,300),
   accessType:s.accessType,serverNow:now,expiresAt,options});
 }));
 app.post('/api/rent/create-order',auth,guarded(async(req,res)=>{
  if(!enabled())throw error(503,'Movie rentals are not enabled yet.');
  const s=await state(req),o=offer(s.movie);
  if(!o)throw error(400,'This movie is not available to rent.');
  if(s.allowed)throw error(409,'You already have access to this movie.');
  if(Number(req.body.expectedAmount)!==o.price||Number(req.body.expectedHours)!==o.hours)throw error(409,'Rental price or duration changed. Refresh and retry.');
  const phone=String(s.profile.mobile||'').replace(/\D/g,'').replace(/^91(?=\d{10}$)/,'');
  if(!/^\d{10}$/.test(phone))throw error(400,'Add a valid Indian mobile number to your profile.');
  const id='MM_'+crypto.randomBytes(16).toString('hex'),ref=db.doc('payment_orders/'+id);
  await ref.set({kind:'rental',uid:req.user.uid,movieId:s.id,movieTitle:String(s.movie.title||'Movie'),customerEmail:req.user.email||'',amount:o.price,currency:'INR',environment:env,hours:o.hours,status:'PENDING',createdAt:stamp()});
  const page=process.env.RENT_PAYMENT_PAGE_URL||'https://mangaloretv3.netlify.app/';
  const url=page+(page.includes('?')?'&':'?')+'order_id='+id;
  const backend=(process.env.PUBLIC_BACKEND_URL||process.env.RENDER_EXTERNAL_URL||'').replace(/\/$/,'');
  const c=await cf('/orders',{order_id:id,order_amount:o.price,order_currency:'INR',customer_details:{customer_id:req.user.uid,customer_phone:phone,...(req.user.email?{customer_email:req.user.email}:{})},order_meta:{return_url:url,...(backend?{notify_url:backend+'/api/webhook/cashfree'}:{})}});
  if(!c.payment_session_id)throw error(502,'Payment session unavailable.');
  await ref.update({sessionHash:sha(c.payment_session_id)});
  res.json({success:true,order_id:id,payment_session_id:c.payment_session_id,amount:o.price,hours:o.hours});
 }));
 app.post('/api/rent/check-order',auth,guarded(async(req,res)=>{
  await checkDevice(req);
  const id=req.body.orderId;if(!/^MM_[a-f0-9]{32}$/.test(id||''))throw error(400,'Invalid order.');
  const o=(await db.doc('payment_orders/'+id).get()).data();
  if(!o||o.kind!=='rental'||o.uid!==req.user.uid)throw error(404,'Rental order not found.');
  try{res.json({success:true,...await verify(id)});}catch{throw error(409,'Payment is not confirmed yet. Retry after completing payment.');}
 }));
 app.get('/api/admin/rental/movie/:id',auth,adminOnly,guarded(async(req,res)=>{
  if(!idOK(req.params.id))throw error(400,'Invalid movie.');
  const m=(await db.doc('movies/'+req.params.id).get()).data();
  if(!managed(m))throw error(404,'Managed movie not found.');
  const media=(await db.doc('movie_rental_sources/'+req.params.id).get()).data();
  if(!media)throw error(404,'Private movie sources are missing.');
  res.json({success:true,media:privateMedia(media)});
 }));
 app.post('/api/admin/rental/movie',auth,adminOnly,guarded(async(req,res)=>{
  const {id,selection,movie,changes=[]}=req.body;
  if(!selection||!MODES.has(selection.mode)||!movie||id&&!idOK(id))throw error(400,'Invalid rental selection.');
  if(selection.mode!=='standard'&&!enabled())throw error(503,'Enable MM_RENTALS_ENABLED after configuring Firestore rules and checkout.');
  const payload=publicMovie(movie,selection),media=privateMedia(movie);
  // A trailer/action cannot point at the same full movie.
  const urls=new Set([media,...media.sources].flatMap(s=>STREAMS.map(k=>s[k])).filter(Boolean));
  for(const k of ['trailerUrl','actionLink','posterImg','tuluImg','trailerThumb','tvSliderImg','bgImg','logoImg'])if(typeof payload[k]==='string'&&/^https:\/\//i.test(payload[k])&&urls.has(https(payload[k])))throw error(400,'Trailer/action link must not point to the protected full movie.');
  if(!Array.isArray(changes)||changes.length>16||changes.some(c=>!Array.isArray(c)||c.length!==2||!idOK(c[0])||typeof c[1]!=='boolean'))throw error(400,'Invalid rail changes.');
  const ref=id?db.doc('movies/'+id):db.collection('movies').doc(),privateRef=db.doc('movie_rental_sources/'+ref.id),railRef=db.doc('settings/home_rails');
  await db.runTransaction(async t=>{
   const existing=await t.get(ref);
   if(id&&!existing.exists)throw error(404,'Movie no longer exists.');
   const rails=changes.length?(await t.get(railRef)).data()||{}:null;
   if(rails){
    const items=Array.isArray(rails.items)?rails.items.map(x=>({...x,movieIds:Array.isArray(x.movieIds)?[...x.movieIds]:[]})):[];
    for(const [rid,add] of changes){const rail=items.find(x=>x.id===rid);if(!rail){if(add)throw error(409,'Rail changed. Reload placement.');continue;}if(add&&!rail.movieIds.includes(ref.id)){if(rail.movieIds.length>=100)throw error(409,'Rail is full.');rail.movieIds.push(ref.id);}else if(!add)rail.movieIds=rail.movieIds.filter(x=>x!==ref.id);}
    t.set(railRef,{items,updatedAt:stamp()},{merge:true});
   }
   t.set(privateRef,{...media,updatedAt:stamp()});
   t.set(ref,{...payload,...(!existing.exists?{timestamp:stamp()}:{}),rentalUpdatedAt:stamp()},{merge:true});
  });
  res.json({success:true,id:ref.id});
 }));
 app.get('/api/admin/rentals',auth,adminOnly,guarded(async(req,res)=>{
  const now=Date.now(),active=req.query.filter!=='expired',base=db.collection('movie_rentals');
  const q=await base.where('expiresAt',active?'>':'<=',now).orderBy('expiresAt',active?'asc':'desc').limit(501).get();
  res.json({success:true,serverNow:now,more:q.size>500,items:q.docs.slice(0,500).map(x=>x.data())});
 }));
}
module.exports={mode,managed,offer,expiry,entitlement,privateMedia,publicMovie,activate,install,key,MEDIA};
