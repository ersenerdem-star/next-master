import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runWilminkDiscovery} from '../../netlify/functions/_shared/catalog/wilmink-discovery-worker.mts';
import {CatalogSourceDeferred} from '../../netlify/functions/_shared/catalog/source-request-budget.mts';

const brand = 'Victor Reinz';
const sourceKey = 'wilmink_victor_reinz_product_catalog';
const listingUrl = 'https://www.wilminkengineparts.com/en/brands/victor-reinz';
const first = {
 url: 'https://www.wilminkengineparts.com/en/gasket-kit-cylinder-head/wg1102919',
 sku: 'WG1102919', code: '02-53640-02', ean: '4026634412053',
};
const later = {
 url: 'https://www.wilminkengineparts.com/en/gasket-cylinder-head/wg1103475',
 sku: 'WG1103475', code: '61-36275-00', ean: '4026634104538',
};
const productFixture = ({url,sku,code,ean}: typeof first) => `
 <script type="application/ld+json">${JSON.stringify({
  '@type':'Product', brand:{name:'Reinz'}, mpn:code, gtin:ean, sku, offers:{url},
 })}</script>
 <div id="specs"><table>
 <tr><th>Brand</th><td>Reinz</td></tr><tr><th>Article number</th><td>${sku}</td></tr>
 <tr><th>External article number</th><td>${code}</td></tr><tr><th>EAN</th><td>${ean}</td></tr>
 <tr><th>Packaging weight (kg)</th><td>0,660</td></tr></table></div>
 <h2>Reinz - Gasket Kit</h2>
 <div id="references"><h3>OE Numbers</h3><span class="search-value">11400-69853</span>
 <h3>Cross-references</h3><span class="search-value">related</span></div>`;

const job = {
 id:'job', lease_token:'lease', mode:'stage',
 manifest:{
  adapter:'wilmink-support-discovery.v1', brand, source_key:sourceKey, page_url:listingUrl, wilmink_recurring:true,
 },
};
const approvedSource = {
 source_key:sourceKey, is_active:true, base_url:listingUrl, license_posture:'allowed',
 credential_boundary:'none', rate_limit_posture:'bounded', robots_posture:'allowed',
 metadata:{
  allowed_brands:[brand], brand_engine_read_allowed:true, listing_available:true,
  victor_reinz_discovery_approved:true, automated_read_only_approved:true, internal_observation_allowed:true,
  automatic_apply:false, brand_engine_enrichment_allowed:false, public_republication:false,
 },
};
const page = {
 pageUrl:listingUrl, page:1, pageFingerprint:'a'.repeat(64),
 urls:[first.url,later.url], nextUrl:listingUrl+'?page=2', lastPage:2,
};

type Receipt = Record<string,unknown>;
type Checkpoint = {
 page?:typeof page;
 captured?:Receipt[];
 rangeProbe?:{outOfRange:Receipt;first?:Receipt;terminal?:Receipt};
};
type Invocation = {name:string;args:Record<string,unknown>};
function mockWorkerDb(source = approvedSource, initialCheckpoint?: Checkpoint, scheduleJobId: string|null = job.id){
 let checkpoint = initialCheckpoint;
 const calls: Invocation[] = [];
 const tables: string[] = [];
 const lookups: string[] = [];
 const db = {
  async rpc(name: string, args: Record<string,unknown>){
   calls.push({name,args:structuredClone(args)});
   switch(name){
    case 'checkpoint_catalog_brand_job':
     checkpoint = structuredClone(args.input_checkpoint) as Checkpoint;
     return {data:null};
    case 'heartbeat_catalog_brand_job':
     return {data:null};
    case 'complete_catalog_wilmink_support':
     return {data:{reviewed:(args.input_products as Receipt[]).length}};
    case 'defer_catalog_brand_source_request':
     return {data:true};
    case 'complete_victor_reinz_wilmink_range_recovery':
     assert.equal(checkpoint?.rangeProbe?.outOfRange.page,218);
     assert.equal(checkpoint?.rangeProbe?.first?.page,1);
     assert.equal(checkpoint?.rangeProbe?.terminal?.page,130);
     assert.equal(checkpoint?.page,undefined);
     return {data:{restartPage:1,verifiedLastPage:130}};
    default:
     return assert.fail('Unexpected write: '+name);
   }
  },
  from(table: string){
   tables.push(table);
   const filters = new Map<string,unknown>();
   const query = {
    select(){return query;},
    eq(column: string, value: unknown){filters.set(column,value);return query;},
    async single(){
     switch(table){
      case 'catalog_external_sources':
       assert.equal(filters.get('source_key'),sourceKey);
       return {data:source};
      case 'catalog_brand_job_items':
       return {data:{checkpoint}};
      case 'brands':
       assert.equal(filters.get('name'),brand);
       return {data:{id:'victor-reinz-brand'}};
      default:
       return assert.fail('Unexpected read: '+table);
     }
    },
    async maybeSingle(){
     assert.equal(table,'catalog_wilmink_support_schedule');
     assert.equal(filters.get('organization_id'),'org');
     assert.equal(filters.get('brand'),brand);
     assert.equal(filters.get('enabled'),true);
     return {data:scheduleJobId?{last_job_id:scheduleJobId}:null};
    },
    then(resolve: (result: {data:Receipt[]}) => void){
     assert.equal(table,'catalog_products');
     assert.equal(filters.get('brand_id'),'victor-reinz-brand');
     const code = String(filters.get('normalized_code'));
     lookups.push(code);
     resolve({data:code===later.code.replaceAll('-','')?
      [{id:'existing',product_code:later.code,ean:later.ean}]:[]});
    },
   };
   return query;
  },
 };
 return {db,calls,tables,lookups,checkpoint:()=>checkpoint};
}

const metadataGates = [
 ['brand_engine_read_allowed',false], ['listing_available',false], ['victor_reinz_discovery_approved',false],
 ['automated_read_only_approved',false], ['internal_observation_allowed',false], ['automatic_apply',true],
 ['brand_engine_enrichment_allowed',true], ['public_republication',true], ['allowed_brands',[]],
] as const;
test('Victor Reinz worker rejects jobs and revoked sources before any upstream reads', async t => {
 const cases: {
  label:string;
  candidate?:typeof job & {manifest:{urls?:string[]}};
  source?:typeof approvedSource;
  scheduleJobId?:string|null;
 }[] = [
  {label:'manual job',candidate:{...job,manifest:{...job.manifest,wilmink_recurring:false}}},
  {label:'manual URLs in recurring job',candidate:{...job,manifest:{...job.manifest,urls:[first.url]}}},
  {label:'publish mode',candidate:{...job,mode:'publish'}},
  {label:'source disabled',source:{...approvedSource,is_active:false}},
  {label:'wrong source URL',source:{...approvedSource,base_url:listingUrl+'-other'}},
  {label:'robots block',source:{...approvedSource,robots_posture:'blocked'}},
  {label:'missing enabled schedule',scheduleJobId:null},
  {label:'job no longer owns the schedule',scheduleJobId:'other-job'},
  ...metadataGates.map(([key,value])=>({label:key,source:{
   ...approvedSource,metadata:{...approvedSource.metadata,[key]:value},
  }})),
 ];
 for(const gate of cases)await t.test(gate.label,async()=>{
  const observed = mockWorkerDb(gate.source,undefined,gate.scheduleJobId);
  const result = await runWilminkDiscovery({
   db:observed.db, organizationId:'org', job:gate.candidate??job,
   readHtml:async()=>assert.fail('Rejected jobs must not read upstream'),
  });
  const error = gate.scheduleJobId!==undefined?'WILMINK_SCHEDULE_UNAVAILABLE':'WILMINK_SOURCE_UNAVAILABLE';
  assert.deepEqual(result,{status:'failed',error});
  assert.deepEqual(observed.tables,[
   'catalog_external_sources','catalog_brand_job_items',
   ...(gate.scheduleJobId!==undefined?['catalog_wilmink_support_schedule']:[]),
  ]);
  assert.deepEqual(observed.calls.map(({name})=>name),['checkpoint_catalog_brand_job']);
  assert.equal(observed.calls[0].args.input_end_status,'failed');
 });
});

test('Victor Reinz resumes the next saved product and retains unregistered source evidence for review', async()=>{
 const observed = mockWorkerDb(approvedSource,{page,captured:[]});
 const urls: string[] = [];
 const readHtml = async (url: string, options: {brand:string; fetchImpl:typeof fetch})=>{
  assert.equal(options.brand,brand);
  assert.equal(typeof options.fetchImpl,'function');
  urls.push(url);
  if(url===first.url)return productFixture(first);
  if(url===later.url)return productFixture(later);
  return assert.fail('Unexpected upstream URL: '+url);
 };
 const inputs = {db:observed.db,organizationId:'org',job,readHtml};
 assert.deepEqual(await runWilminkDiscovery({...inputs,maxMs:0}),{status:'paused',captured:1});
 assert.deepEqual(urls,[first.url]);
 assert.equal(observed.calls.at(-1)?.args.input_end_status,'paused');
 const saved = observed.checkpoint()?.captured?.[0];
 assert.equal(saved?.sourceUrl,first.url);
 assert.equal(saved?.sourceKey,sourceKey);
 assert.equal(saved?.brand,brand);
 assert.equal(saved?.authority,'distributor');
 assert.equal(saved?.exactIdentity,true);
 assert.equal(saved?.sourceSku,first.sku);
 assert.equal(saved?.code,first.code);
 assert.equal(saved?.unavailable,'CATALOG_PRODUCT_NOT_REGISTERED');
 assert.deepEqual(saved?.fields,{});
 assert.deepEqual(saved?.sourceFields,{description:'Gasket Kit',ean:first.ean,oem_no:'11400-69853'});
 assert.match(String(saved?.fingerprint),/^[a-f0-9]{64}$/);

 assert.deepEqual(await runWilminkDiscovery(inputs),{status:'reviewed',reviewed:2});
 assert.deepEqual(urls,[first.url,later.url]);
 assert.deepEqual(observed.lookups,[first.code,later.code].map(code=>code.replaceAll('-','')));
 const complete = observed.calls.at(-1);
 assert.equal(complete?.name,'complete_catalog_wilmink_support');
 assert.deepEqual(complete?.args.input_page,page);
 const reviews = complete?.args.input_products as Receipt[];
 assert.deepEqual(reviews[0],saved);
 assert.equal(reviews[1].code,later.code);
 assert.equal(reviews[1].unavailable,undefined);
 assert.deepEqual(reviews[1].sourceFields,{description:'Gasket Kit',ean:later.ean,oem_no:'11400-69853'});
 assert.ok(observed.calls.every(({name})=>[
  'heartbeat_catalog_brand_job','checkpoint_catalog_brand_job','complete_catalog_wilmink_support',
 ].includes(name)));
});

const listingFixture=(displayed:number,last:number,products:boolean,links:number[]=[])=>[
 `<link rel="canonical" href="${listingUrl}" />`,
 `<div class="col-12 text-center p-2">Page ${displayed} of ${last}</div>`,
 products?`<li class="noscript-product-item"><a href="${first.url}"><span class="product-brand">Reinz</span></a></li>`:'',
 ...links.map(pageNumber=>`<a href="${listingUrl}?page=${pageNumber}">Page</a>`),
].join('');
const expiredUrl=listingUrl+'?page=218';
const terminalUrl=listingUrl+'?page=130';
const expiredJob={...job,manifest:{...job.manifest,page_url:expiredUrl}};

test('Victor Reinz confirms a shorter topology and resumes the last validation after a permit wait',async()=>{
 const observed=mockWorkerDb();
 const urls:string[]=[];
 let permitted=false;
 const retryAt=new Date(Date.now()+60_000).toISOString();
 const readHtml=async(url:string)=>{
  urls.push(url);
  if(url===expiredUrl)return listingFixture(130,130,false,[129]);
  if(url===listingUrl)return listingFixture(1,130,true,[2,130]);
  if(url===terminalUrl){
   if(!permitted)throw new CatalogSourceDeferred(retryAt);
   return listingFixture(130,130,true,[129]);
  }
  return assert.fail('Unexpected upstream URL: '+url);
 };
 const input={db:observed.db,organizationId:'org',job:expiredJob,readHtml};
 assert.deepEqual(await runWilminkDiscovery(input),{
  claimed:true,status:'paused',error:'CATALOG_SOURCE_BUDGET_WAIT',retryAt,
 });
 assert.deepEqual(urls,[expiredUrl,listingUrl,terminalUrl]);
 assert.equal(observed.checkpoint()?.rangeProbe?.first?.lastPage,130);
 assert.equal(observed.checkpoint()?.rangeProbe?.terminal,undefined);
 assert.deepEqual(await runWilminkDiscovery({...input,readHtml:async url=>{
  permitted=true;
  return readHtml(url);
 }}),{status:'reviewed',restartPage:1,verifiedLastPage:130});
 assert.deepEqual(urls,[expiredUrl,listingUrl,terminalUrl,terminalUrl]);
 assert.equal(observed.calls.at(-1)?.name,'complete_victor_reinz_wilmink_range_recovery');
 assert.deepEqual(observed.lookups,[]);
});

test('Victor Reinz keeps the cursor when the purported shorter terminal page is empty',async()=>{
 const observed=mockWorkerDb();
 const urls:string[]=[];
 const result=await runWilminkDiscovery({
  db:observed.db,organizationId:'org',job:expiredJob,readHtml:async(url:string)=>{
   urls.push(url);
   if(url===expiredUrl)return listingFixture(130,130,false,[129]);
   if(url===listingUrl)return listingFixture(1,130,true,[2,130]);
   if(url===terminalUrl)return listingFixture(130,130,false,[129]);
   return assert.fail('Unexpected upstream URL: '+url);
  },
 });
 assert.deepEqual(result,{status:'failed',error:'WILMINK_BRAND_PAGE_EMPTY_OR_INVALID'});
 assert.deepEqual(urls,[expiredUrl,listingUrl,terminalUrl]);
 assert.equal(observed.calls.at(-1)?.args.input_end_status,'failed');
 assert.equal(observed.checkpoint()?.rangeProbe?.terminal,undefined);
 assert(!observed.calls.some(({name})=>name==='complete_victor_reinz_wilmink_range_recovery'));
});

test('Victor Reinz leaves in-range empty listings at their current cursor',async()=>{
 const observed=mockWorkerDb();
 const urls:string[]=[];
 const result=await runWilminkDiscovery({
  db:observed.db,organizationId:'org',job:expiredJob,readHtml:async(url:string)=>{
   urls.push(url);
   return listingFixture(218,300,false,[219,300]);
  },
 });
 assert.deepEqual(result,{status:'failed',error:'WILMINK_BRAND_PAGE_EMPTY_OR_INVALID'});
 assert.deepEqual(urls,[expiredUrl]);
 assert.equal(observed.checkpoint()?.rangeProbe,undefined);
});
