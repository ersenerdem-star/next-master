import {createHash} from 'node:crypto';
import {WILMINK_SUPPORT_SCAN,wilminkSource} from './wilmink-sources.mjs';
import {catalogRowFailure} from './catalog-row-failures.mjs';
import {WILMINK_SCAN,parseWilminkBrandPage,parseWilminkProduct,readVictorReinzPageRange,readWilminkHtml,wilminkReview} from './wilmink-kolbenschmidt.mjs';
import {budgetedCatalogFetch,CatalogSourceDeferred,deferCatalogSourceJob} from './source-request-budget.mts';
import {exactCatalogCode} from './supplier-enrichment-plan.mjs';

const rangeProbeLifetimeMs=30*60*1000;

export async function runWilminkDiscovery({db,organizationId,job,maxMs=210000,readHtml=readWilminkHtml}:any){
 const support=job.manifest.adapter===WILMINK_SUPPORT_SCAN,config=wilminkSource(support?job.manifest.brand:'Kolbenschmidt');
 // Keep the distributor crawl strictly serial.  The dispatcher already admits
 // one brand job per organization; this delay also protects Wilmink when a
 // single discovery package contains many product pages.
 const requestIntervalMs=Math.max(1000,Math.min(15000,Number(process.env.WILMINK_REQUEST_INTERVAL_MS||1500)));
 let lastReadAt=0;
 const fetchImpl=budgetedCatalogFetch(db,'wilmink');
 const read=async(url:string)=>{
  const wait=Math.max(0,requestIntervalMs-(Date.now()-lastReadAt));
  if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
  const result=await readHtml(url,{brand:config.brand,fetchImpl});
  lastReadAt=Date.now();
  return result;
 };
 const scope={input_org:organizationId,input_job:job.id,input_token:job.lease_token},started=Date.now();
 const rpc=async(name:string,args:any)=>{const r=await db.rpc(name,args);if(r.error)throw Error(r.error.message);return r.data;};
 const source=await db.from('catalog_external_sources').select('*').eq('organization_id',organizationId).eq('source_key',config.sourceKey).single();
 const found=await db.from('catalog_brand_job_items').select('*').eq('organization_id',organizationId).eq('job_id',job.id).eq('item_index',0).single();
 let checkpoint=found.data?.checkpoint||{};
 const save=(status:any=null,error:any=null)=>rpc('checkpoint_catalog_brand_job',{...scope,input_index:0,input_observation:null,input_checkpoint:checkpoint,input_state:'pending',input_advance:false,input_end_status:status,input_error:error});
 try{
  if(source.error||found.error)throw Error('WILMINK_SOURCE_UNAVAILABLE');
  if(!([WILMINK_SCAN,WILMINK_SUPPORT_SCAN].includes(job.manifest.adapter))||(!support&&config.brand!=='Kolbenschmidt')||job.manifest.brand!==config.brand||job.manifest.source_key!==config.sourceKey||job.mode!=='stage'||!source.data.is_active||!['allowed','internal_review_required'].includes(source.data.license_posture)||source.data.credential_boundary!=='none'||source.data.rate_limit_posture!=='bounded'||source.data.metadata?.brand_engine_read_allowed!==true||!source.data.metadata?.allowed_brands?.includes(config.brand))throw Error('WILMINK_SOURCE_UNAVAILABLE');
  if(support && job.manifest.wilmink_recurring===true && (
    job.manifest.urls || !config.pageUrl || source.data.base_url!==config.pageUrl ||
    source.data.robots_posture!=='allowed' || source.data.metadata?.listing_available!==true
  ))throw Error('WILMINK_SOURCE_UNAVAILABLE');
  const victorReinz=config.brand==='Victor Reinz';
  if(victorReinz&&(
   job.manifest.wilmink_recurring!==true||source.data.metadata?.victor_reinz_discovery_approved!==true||
   source.data.metadata?.automated_read_only_approved!==true||source.data.metadata?.internal_observation_allowed!==true||
   source.data.metadata?.automatic_apply!==false||source.data.metadata?.brand_engine_enrichment_allowed!==false||
   source.data.metadata?.public_republication!==false
  ))throw Error('WILMINK_SOURCE_UNAVAILABLE');
  if(victorReinz){
   const schedule=await db.from('catalog_wilmink_support_schedule').select('last_job_id')
    .eq('organization_id',organizationId).eq('brand',config.brand).eq('enabled',true).maybeSingle();
   if(schedule.error||schedule.data?.last_job_id!==job.id)throw Error('WILMINK_SCHEDULE_UNAVAILABLE');
  }
  const brand=await db.from('brands').select('id').eq('organization_id',organizationId).eq('name',config.brand).single();if(brand.error)throw Error('WILMINK_BRAND_UNAVAILABLE');
  // Older workers shortened the saved receipt when the same WG article had
  // multiple URLs. Restart only this page if its ordered receipt is damaged.
  if(checkpoint.page&&(!Array.isArray(checkpoint.page.urls)||!Array.isArray(checkpoint.captured)||checkpoint.captured.length>checkpoint.page.urls.length||checkpoint.captured.some((v:any,i:number)=>v.sourceUrl!==checkpoint.page.urls[i]))){checkpoint={};await save();}
  if(!checkpoint.page){
   if(job.manifest.urls){
    checkpoint={page:{pageUrl:null,page:null,pageFingerprint:createHash('sha256').update(JSON.stringify(job.manifest.urls)).digest('hex'),urls:job.manifest.urls,nextUrl:null,lastPage:null},captured:[]};
   }else{
    const pageUrl=job.manifest.page_url;
    let probe=victorReinz?checkpoint.rangeProbe:undefined;
    const elapsed=Date.now()-Date.parse(probe?.checkedAt);
    if(probe?.outOfRange?.pageUrl!==pageUrl||!(elapsed>=0&&elapsed<rangeProbeLifetimeMs))probe=undefined;
    if(!probe){
     const html=await read(pageUrl);
     try{
      checkpoint={page:parseWilminkBrandPage(html,pageUrl,config.brand),captured:[]};
     }catch(error){
      if(!victorReinz||pageUrl===config.pageUrl||!(error instanceof Error)||error.message!=='WILMINK_BRAND_PAGE_EMPTY_OR_INVALID')throw error;
      const outOfRange=readVictorReinzPageRange(html,pageUrl);
      if(outOfRange.hasProductCards||outOfRange.displayedPage!==outOfRange.lastPage||outOfRange.page<=outOfRange.lastPage)throw error;
      probe={checkedAt:new Date().toISOString(),outOfRange};
     }
    }
    if(probe){
     // An empty response alone never advances the cursor. Confirm the new
     // range with real products at both ends, preserving work on a budget wait.
     const lastPage=probe.outOfRange.lastPage;
     const readBoundary=async(url:string,page:number)=>{
      await rpc('heartbeat_catalog_brand_job',scope);
      const html=await read(url).catch(error=>{
       if(error instanceof Error&&error.message==='WILMINK_HTTP_404')throw Error('WILMINK_BRAND_PAGE_RANGE_UNCONFIRMED');
       throw error;
      });
      const range=readVictorReinzPageRange(html,url);
      const listing=parseWilminkBrandPage(html,url,config.brand);
      if(range.displayedPage!==page||range.lastPage!==lastPage||!range.hasProductCards||
       listing.lastPage!==lastPage||listing.nextUrl!==(page<lastPage?config.pageUrl+'?page=2':null)){
       throw Error('WILMINK_BRAND_PAGE_RANGE_UNCONFIRMED');
      }
      return {...range,nextUrl:listing.nextUrl};
     };
     if(!probe.first){
      checkpoint={rangeProbe:probe};
      await save();
      probe.first=await readBoundary(config.pageUrl,1);
      await save();
     }
     probe.terminal=lastPage===1?probe.first:await readBoundary(config.pageUrl+'?page='+lastPage,lastPage);
     await save();
     const result=await rpc('complete_victor_reinz_wilmink_range_recovery',scope);
     return {status:'reviewed',...result};
    }
   }
   await save();
  }
  for(let n=checkpoint.captured.length;n<checkpoint.page.urls.length;n++){
   await rpc('heartbeat_catalog_brand_job',scope);const url=checkpoint.page.urls[n];
   try{
    const product=parseWilminkProduct(await read(url),{sourceUrl:url,expectedBrand:config.brand});
    const current=await db.from('catalog_products').select('*').eq('organization_id',organizationId).eq('brand_id',brand.data.id).eq('normalized_code',product.code.replace(/[^a-z0-9]/gi,'').toUpperCase());if(current.error)throw Error(current.error.message);
    const exact=(current.data||[]).filter((p:any)=>exactCatalogCode(p.product_code)===product.code);
    const review=exact.length===1?wilminkReview(product,exact[0]):{
     ...product,fields:{},before:null,unavailable:exact.length?'CATALOG_IDENTITY_AMBIGUOUS':'CATALOG_PRODUCT_NOT_REGISTERED',
     ...(victorReinz?{sourceFields:product.fields}:{}),
    };
    checkpoint.captured.push(Buffer.byteLength(JSON.stringify(review))>128000?{sourceUrl:url,code:product.code,unavailable:'CATALOG_REVIEW_RECEIPT_TOO_LARGE'}:review);
   }catch(e:any){if(!['WILMINK_HTTP_404','WILMINK_EXACT_IDENTITY_INVALID','WILMINK_DESCRIPTION_MISSING'].includes(e.message)&&!catalogRowFailure(e))throw e;checkpoint.captured.push({sourceUrl:url,unavailable:e.message});}
   await save();
   if(Date.now()-started>=maxMs){await save('paused');return {status:'paused',captured:checkpoint.captured.length};}
  }
  // The same Wilmink WG article can appear under several SEO slugs. Treat
  // identical article/EAN aliases as one source record before checking whether
  // a manufacturer code really maps to multiple distributor articles.
  {const aliases=new Set<string>();checkpoint.captured=checkpoint.captured.map((v:any)=>{
    if(!v.code||!v.sourceSku||!v.sourceFields?.ean||v.unavailable)return v;
    const identity=`${v.code}|${v.sourceSku}|${v.sourceFields.ean}`;
    if(aliases.has(identity))return {sourceUrl:v.sourceUrl,code:v.code,unavailable:'WILMINK_DUPLICATE_SOURCE_ALIAS'};
    aliases.add(identity);return v;
   });
   const counts=new Map<string,number>();for(const v of checkpoint.captured)if(v.code&&!v.unavailable)counts.set(v.code,(counts.get(v.code)||0)+1);
   for(const v of checkpoint.captured)if((counts.get(v.code)||0)>1){v.fields={};v.unavailable='WILMINK_DUPLICATE_ARTICLE';}
   await save();}
  const result=await rpc(support?'complete_catalog_wilmink_support':'complete_catalog_wilmink_discovery',{...scope,input_page:checkpoint.page,input_products:checkpoint.captured});
  return {status:'reviewed',...result};
 }catch(e:any){if(e instanceof CatalogSourceDeferred)return deferCatalogSourceJob(db,scope,e);const message=String(e.message||'WILMINK_DISCOVERY_FAILED').slice(0,200),transient=/HTTP_(429|5\d\d)|timeout|abort|fetch failed|ECONN|network/i.test(message)&&Number(job.retry_attempts||0)<4;
  await save(transient?'paused':'failed',message).catch(()=>{});return {status:transient?'paused':'failed',error:message};}
}

export function wilminkProvider(db:any,organizationId:string,brandId:string,brandName='Kolbenschmidt'){const config=wilminkSource(brandName);return {key:config.sourceKey,fetch:async(code:string)=>{
 const current=await db.from('catalog_products').select('id,product_code').eq('organization_id',organizationId).eq('brand_id',brandId).eq('normalized_code',code.replace(/[^a-z0-9]/gi,'').toUpperCase());if(current.error)throw Error(current.error.message);
 const exact=(current.data||[]).filter((p:any)=>exactCatalogCode(p.product_code)===exactCatalogCode(code));if(exact.length!==1)throw Error('CATALOG_IDENTITY_MISSING_OR_AMBIGUOUS');
 const receipt=await db.from('catalog_product_source_records').select('source_url').eq('organization_id',organizationId).eq('catalog_product_id',exact[0].id).eq('source_key',config.sourceKey).order('retrieved_at',{ascending:false}).limit(1).maybeSingle();if(receipt.error)throw Error(receipt.error.message);if(!receipt.data)throw Error('WILMINK_SOURCE_INDEX_MISSING');
 return parseWilminkProduct(await readWilminkHtml(receipt.data.source_url,{brand:config.brand,fetchImpl:budgetedCatalogFetch(db,'wilmink')}),{sourceUrl:receipt.data.source_url,expectedCode:code,expectedBrand:config.brand});
 }};}
