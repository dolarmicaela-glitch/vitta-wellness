import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import mp from '../lib/mercadopago.js';

const { settings, mercadoRequest, CheckoutError } = mp;
const PRODUCT = 'vitta-detox-7-dias';
const AMOUNT = 14900;
const CURRENCY = 'ARS';
const PDF_SIZE = 46773;
const PDF_SHA = 'd581a48dcea7696a6cac41f5df2311e9f19b353f569bd790143a65a430a182eb';
const UPLOAD_HASH = 'a469e431dda97b605d7f7d081baa608411d58a3793ef7efdf6da9a4843ab5238';
const KEY = 'detox/' + PDF_SHA + '.pdf';
const DAY = 86400000;
const PREFIX = '/.netlify/functions/mp-detox';
const HEADERS = {'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow'};
const fail = (status, message) => { throw new CheckoutError(status, message); };
const json = (value, status = 200) => new Response(JSON.stringify(value), {status, headers:{...HEADERS,'Content-Type':'application/json; charset=utf-8'}});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const keyFor = key => createHmac('sha256', key).update('VITTA:DETOX:SESSION:v1').digest();
const validId = x => /^\d{1,25}$/.test(String(x || ''));
const pdfValid = bytes => bytes?.byteLength===PDF_SIZE && digest(Buffer.from(bytes)) === PDF_SHA;
const realStore = async () => (await import('@netlify/blobs')).getStore('vitta-detox-private');
async function file(store) {
  const bytes = await store.get(KEY, {type:'arrayBuffer',consistency:'strong'});
  return pdfValid(bytes) ? bytes : null;
}
function sign(value,key) {
  const encoded = Buffer.from(JSON.stringify(value)).toString('base64url');
  return encoded+'.'+createHmac('sha256',key).update(encoded).digest('base64url');
}
function read(value,key,now,purpose) {
  if (typeof value!=='string'||value.length>1600) fail(400,'No pudimos identificar esta compra.');
  const parts = value.split('.');
  if(parts.length!==2||!parts.every(v=>/^[A-Za-z0-9_-]+$/.test(v))) fail(400,'No pudimos identificar esta compra.');
  const supplied=Buffer.from(parts[1],'base64url');
  const expected=createHmac('sha256',key).update(parts[0]).digest();
  if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected)) fail(403,'El acceso de esta compra no es válido.');
  let claim;
  try { claim=JSON.parse(Buffer.from(parts[0],'base64url')); } catch { fail(400,'No pudimos identificar esta compra.'); }
  if(!claim||claim.purpose!==purpose||claim.product!==PRODUCT||claim.amount!==AMOUNT||claim.currency!==CURRENCY||
    !/^vitta-detox-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claim.reference||'')||
    !Number.isFinite(claim.expires)||claim.expires<now||(purpose==='download'&&!validId(claim.payment_id))) fail(403,'El acceso de esta compra no es válido o venció.');
  return claim;
}
const paymentMatch=(payment,claim)=>payment && validId(payment.id)&&payment.external_reference===claim.reference&&payment.currency_id===CURRENCY&&Number(payment.transaction_amount)===AMOUNT&&payment.live_mode===true;
async function verifyPayment(claim,paymentId,config,fetchImpl) {
  let id=paymentId;
  if(id&&!validId(id)) fail(400,'No pudimos identificar el pago.');
  if(!id){
    const query=new URLSearchParams({external_reference:claim.reference,limit:'50',sort:'date_created',criteria:'desc'});
    const result=await mercadoRequest('/v1/payments/search?'+query,{method:'GET'},config,fetchImpl);
    const valid=(Array.isArray(result.results)?result.results:[]).filter(p=>paymentMatch(p,claim));
    id=(valid.find(p=>p.status==='approved')||valid[0])?.id;
    if(!id) return {status:'not_found'};
  }
  const payment=await mercadoRequest('/v1/payments/'+id,{method:'GET'},config,fetchImpl);
  if(String(payment.id)!==String(id)||!paymentMatch(payment,claim)) fail(409,'El pago no corresponde al detox.');
  return payment;
}
const isMercadoPago=url=>url.protocol==='https:'&&!url.username&&!url.password&&['www.mercadopago.com.ar','mercadopago.com.ar','www.mercadopago.com','mercadopago.com'].includes(url.hostname);
async function bodyJson(request) {
  const raw=await request.text();
  if(raw.length>5000) fail(413,'Solicitud demasiado grande.');
  try { const data=JSON.parse(raw||'{}'); if(!data||typeof data!=='object'||Array.isArray(data)) throw 0; return data; } catch { fail(400,'Solicitud inválida.'); }
}
function sameSite(request,config) {
  if(request.headers.get('origin')!==config.origin) fail(403,'Solicitud no permitida.');
}

export function createHandler({env,fetchImpl,now=()=>Date.now(),uuid=randomUUID,getStore=realStore}={}) {
  return async request=>{
    try {
      const url=new URL(request.url);
      const op=url.searchParams.get('op');
      const config=settings(env);
      const key=keyFor(config.signingKey);
      if(op==='setup'){
        if(request.method!=='POST') fail(405,'Método no permitido.');
        sameSite(request,config);
        const secret=request.headers.get('authorization')||'';
        if(!/^Bearer [0-9a-f]{64}$/.test(secret)||!timingSafeEqual(Buffer.from(digest(secret.slice(7)),'hex'),Buffer.from(UPLOAD_HASH,'hex'))) fail(403,'Carga no autorizada.');
        const store=await getStore();
        if(await file(store)) return json({status:'already_stored',bytes:PDF_SIZE,sha256:PDF_SHA});
        if(Number(request.headers.get('content-length')||0)>PDF_SIZE) fail(413,'Archivo incorrecto.');
        const bytes=await request.arrayBuffer();
        if(!pdfValid(bytes)) fail(400,'El archivo no es la versión aprobada.');
        await store.set(KEY,bytes,{metadata:{sha256:PDF_SHA,product:PRODUCT}});
        if(!await file(store)) fail(503,'No se pudo verificar el archivo.');
        return json({status:'stored',bytes:PDF_SIZE,sha256:PDF_SHA});
      }
      if(op==='checkout'){
        if(request.method!=='POST') fail(405,'Método no permitido.');
        sameSite(request,config);
        if(!await file(await getStore())) fail(503,'La descarga todavía no está habilitada. No se generó ningún cobro.');
        const reference='vitta-detox-'+uuid();
        const claim={purpose:'purchase',product:PRODUCT,reference,amount:AMOUNT,currency:CURRENCY,expires:now()+10*365*DAY};
        const session=sign(claim,key);
        const back=new URL('/detox-vitta-7-dias.html',config.origin);
        back.searchParams.set('session',session);
        const backUrls={};
        for(const state of ['success','pending','failure']){
          const page=new URL(back); page.searchParams.set('result',state); backUrls[state]=page.href;
        }
        const pref=await mercadoRequest('/checkout/preferences',{
          method:'POST',body:JSON.stringify({
            items:[{id:PRODUCT,title:'VITTA Detox 7 días',description:'Guía digital PDF · VITTA',quantity:1,currency_id:CURRENCY,unit_price:AMOUNT}],
            external_reference:reference,metadata:{product:PRODUCT},back_urls:backUrls,auto_return:'approved',
            payment_methods:{installments:1,default_installments:1},statement_descriptor:'VITTA DETOX',
            expires:true,expiration_date_to:new Date(now()+DAY).toISOString()
          })
        },config,fetchImpl);
        let checkout; try{checkout=new URL(pref.init_point);}catch{fail(502,'No pudimos abrir Mercado Pago.');}
        if(!isMercadoPago(checkout)) fail(502,'No pudimos abrir Mercado Pago.');
        return json({checkout_url:checkout.href,session});
      }
      if(op==='verify'){
        if(request.method!=='POST') fail(405,'Método no permitido.');
        sameSite(request,config);
        const data=await bodyJson(request);
        const claim=read(data.session,key,now(),'purchase');
        const payment=await verifyPayment(claim,data.payment_id,config,fetchImpl);
        if(payment.status!=='approved') return json({status:payment.status||'unknown'});
        if(!await file(await getStore())) fail(503,'Tu pago fue aprobado, pero no pudimos preparar el archivo. Escribile a VITTA.');
        const ticket=sign({...claim,purpose:'download',expires:now()+5*60000,payment_id:String(payment.id)},key);
        const download=new URL(PREFIX,config.origin);
        download.searchParams.set('op','download'); download.searchParams.set('ticket',ticket);
        return json({status:'approved',payment_id:String(payment.id),download_url:download.href});
      }
      if(op==='download'){
        if(request.method!=='GET') fail(405,'Método no permitido.');
        const claim=read(url.searchParams.get('ticket'),key,now(),'download');
        const payment=await verifyPayment(claim,claim.payment_id,config,fetchImpl);
        if(payment.status!=='approved') fail(403,'El pago todavía no está aprobado o ya no está vigente.');
        const bytes=await file(await getStore());
        if(!bytes) fail(503,'La descarga no está disponible.');
        return new Response(bytes,{headers:{...HEADERS,'Content-Type':'application/pdf','Content-Length':String(PDF_SIZE),'Content-Disposition':'attachment; filename="VITTA_DETOX_7_DIAS.pdf"'}});
      }
      fail(404,'Página no encontrada.');
    } catch(error) {
      return json({error:error instanceof CheckoutError?error.message:'No pudimos completar la solicitud. Intentá nuevamente.'},error instanceof CheckoutError?error.status:500);
    }
  };
}
export default createHandler();
