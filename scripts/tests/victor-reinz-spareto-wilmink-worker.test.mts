import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runBrandJob} from '../../netlify/functions/_shared/catalog/brand-job-worker.mts';
import {
 VICTOR_REINZ_SPARETO_ADAPTER, VICTOR_REINZ_SPARETO_LISTING, VICTOR_REINZ_SPARETO_SOURCE,
} from '../../netlify/functions/_shared/catalog/victor-reinz-spareto-review.mts';
import {WILMINK_VICTOR_REINZ_SOURCE} from '../../netlify/functions/_shared/catalog/wilmink-kolbenschmidt.mjs';

const organizationId = 'org';
const brand = 'Victor Reinz';
const brandId = 'victor-reinz-brand';
const jobId = 'bridge-job';
const wilminkJobId = '3f16bea1-3258-4aac-8b24-6a65de242420';
const ean = '4026634412053';
const changedEan = '4026634293997';
const imageUrl = 'https://cdn.spareto.com/variants/images/000/516/271/original/product.jpg';
const products = [
 ['01-10000-01','ff244112-7304-46f3-85d5-8c32f31d4b62'],
 ['01-10012-01','f9dfc537-32e3-4c82-b6b9-bd36d3441601'],
 ['11-33992-01','b196b2f1-6788-4dcb-b2cb-5278db60c812'],
].map(([code,catalogProductId])=>({
 code,catalogProductId,wilminkJobId,expectedEan:ean,
 sourceUrl:'https://spareto.com/products/reinz-gasket/'+code,
}));
const [changed,conflicting,matching] = products;
const job = {
 lease_token:'lease', mode:'stage', next_index:0, total_items:products.length,
 manifest:{
  brand, source_key:VICTOR_REINZ_SPARETO_SOURCE, adapter:VICTOR_REINZ_SPARETO_ADAPTER,
  wilmink_spareto_followup:true, products,
 },
};
const spareto = {
 source_key:VICTOR_REINZ_SPARETO_SOURCE, base_url:VICTOR_REINZ_SPARETO_LISTING,
 is_active:true, license_posture:'internal_review_required', robots_posture:'allowed',
 credential_boundary:'none', rate_limit_posture:'bounded',
 metadata:{
  brand_engine_read_allowed:true, allowed_brands:[brand], exact_product_review_only:true,
  automated_read_only_approved:true, automatic_apply:false, public_republication:false,
  victor_reinz_wilmink_bridge_approved:true, internal_observation_allowed:true,
 },
};
const wilmink = {
 ...spareto, source_key:WILMINK_VICTOR_REINZ_SOURCE,
 metadata:{
  ...spareto.metadata,
  victor_reinz_secondary_products:{
   [matching.code]:{url:'https://www.wilminkengineparts.com/en/gasket/wg1001234',ean},
  },
 },
};
const catalogRow = {
 id:matching.catalogProductId, product_code:matching.code, ean,
 description:'Existing catalog description', image_url:' ', origin:null, hs_code:null,
};

function productHtml(code:string,gtin:string){
 return `<div itemtype="https://schema.org/Product">
 <meta content="${gtin}" itemprop="gtin13"><meta content="${imageUrl}" itemprop="image">
 <h1><meta content="VICTOR REINZ" itemprop="name"><span itemprop="mpn">${code}</span>
 <span itemprop="name">Gasket</span></h1>
 <table><tr><td>Customs Code</td><td>401693</td></tr><tr><td>Country of Origin</td><td>Germany</td></tr></table>
 <p>Production discontinued</p>
 <p>Product has been replaced by: <a href="/products/reinz-gasket/11-33992-02">11-33992-02</a></p>
 <section id="nav-alternatives"></section></div>`;
}

type Receipt = {
 unavailable?:string;
 sourceFields?:Record<string,unknown>;
 fields:Record<string,unknown>;
 before:Record<string,unknown>;
 canonicalWrite:boolean;
 missingEvidenceFields?:string[];
 wilminkFollowup:{jobId:string;ean:string};
 imageEvidence?:{candidates:string[]};
 lifecycle:{checks:Record<string,string>;sourceStatus?:string;replacementCandidates?:{targetIdentityVerified:boolean}[];reviewOnly:boolean};
 replacements:unknown[];
};

test('Victor Reinz follow-up uses the Spareto quota and continues after changed catalog identity and a conflicting EAN',async t=>{
 const requests:string[] = [];
 const actions:string[] = [];
 const checkpoints:{index:number;receipt:Receipt}[] = [];
 const catalogLookups:string[] = [];
 const db = {
  async rpc(name:string,args:Record<string,unknown>){
   actions.push(name);
   switch(name){
    case 'claim_catalog_brand_job':
     assert.deepEqual(args,{input_org:organizationId,input_job:jobId});
     return {data:job};
    case 'heartbeat_catalog_brand_job':
     assert.deepEqual(args,{input_org:organizationId,input_job:jobId,input_token:job.lease_token});
     return {data:true};
    case 'acquire_catalog_source_request':
     assert.deepEqual(args,{input_group:'spareto'});
     return {data:{granted:true}};
    case 'checkpoint_catalog_brand_job':
     assert.equal(args.input_state,'reviewed');
     assert.equal(args.input_advance,true);
     checkpoints.push({index:args.input_index as number,receipt:structuredClone(args.input_observation) as Receipt});
     return {data:true};
    default:
     return assert.fail('Unexpected RPC: '+name);
   }
  },
  from(table:string){
   const filters = new Map<string,unknown>();
   const query = {
    select(){return query;},
    eq(column:string,value:unknown){filters.set(column,value);return query;},
    contains(column:string,value:unknown){filters.set(column,value);return query;},
    async single(){
     assert.equal(filters.get('organization_id'),organizationId);
     switch(table){
      case 'catalog_external_sources':
       assert.equal(filters.get('source_key'),VICTOR_REINZ_SPARETO_SOURCE);
       return {data:spareto};
      case 'brands':
       assert.equal(filters.get('name'),brand);
       return {data:{id:brandId}};
      case 'catalog_brand_job_items':
       assert.equal(filters.get('job_id'),jobId);
       return {data:{product_code:products[filters.get('item_index') as number].code}};
      default:
       return assert.fail('Unexpected read: '+table);
     }
    },
    async maybeSingle(){
     assert.equal(filters.get('organization_id'),organizationId);
     if(table==='catalog_external_sources'){
      if(filters.get('source_key')==='spareto_victor_reinz_image_description_publication'){
       assert.deepEqual(filters.get('metadata'),{
        automatic_apply:true,automatic_application_policy:'victor-reinz-receipt-missing-only.v1',
        public_republication:true,existing_cards_only:true,missing_fields_only:true,field_policy:['image_url'],
       });
       return {data:null};
      }
      assert.equal(filters.get('source_key'),WILMINK_VICTOR_REINZ_SOURCE);
      return {data:wilmink};
     }
     assert.equal(table,'catalog_victor_reinz_spareto_followups');
     const item = products.find(product=>product.code===filters.get('product_code'));
     assert.ok(item);
     return {data:{
      expected_ean:item.expectedEan,wilmink_job_id:item.wilminkJobId,
      catalog_product_id:item.catalogProductId,identity_conflict:false,
     }};
    },
    then(resolve:(result:{data:(typeof catalogRow)[]})=>void){
     assert.equal(table,'catalog_products');
     assert.equal(filters.get('organization_id'),organizationId);
     assert.equal(filters.get('brand_id'),brandId);
     const item = products.find(product=>product.code.replaceAll('-','')===filters.get('normalized_code'));
     assert.ok(item);
     catalogLookups.push(item.code);
     const scoped = {...catalogRow,product_code:item.code,id:item===changed?'new-catalog-id':item.catalogProductId};
     resolve({data:item===matching?[{...scoped,product_code:item.code.replaceAll('-',''),id:'compact-alias-id'},scoped]:[scoped]});
    },
   };
   return query;
  },
 };
 t.mock.method(globalThis,'fetch',async(url:string,options:RequestInit)=>{
  assert.equal(actions.at(-1),'acquire_catalog_source_request');
  assert.equal(options.redirect,'error');
  requests.push(url);
  if(url===conflicting.sourceUrl)return new Response(productHtml(conflicting.code,changedEan));
  assert.equal(url,matching.sourceUrl);
  return new Response(productHtml(matching.code,ean));
 });

 const result = await runBrandJob({db,organizationId,jobId,providerFactory:()=>null});
 assert.deepEqual(result,{claimed:true,status:'reviewed'});
 assert.deepEqual(catalogLookups,products.map(({code})=>code));
 assert.deepEqual(requests,[conflicting.sourceUrl,matching.sourceUrl]);
 assert.deepEqual(actions,[
  'claim_catalog_brand_job',
  'heartbeat_catalog_brand_job','checkpoint_catalog_brand_job',
  'heartbeat_catalog_brand_job','acquire_catalog_source_request','checkpoint_catalog_brand_job',
  'heartbeat_catalog_brand_job','acquire_catalog_source_request','checkpoint_catalog_brand_job',
 ]);
 assert.deepEqual(checkpoints.map(({index})=>index),[0,1,2]);
 const [idHold,eanHold,ready] = checkpoints.map(({receipt})=>receipt);
 assert.equal(idHold.unavailable,'CATALOG_IDENTITY_CHANGED_SINCE_REVIEW');
 assert.equal(eanHold.unavailable,'SPARETO_EAN_IDENTITY_CONFLICT');
 for(const held of [idHold,eanHold]){
  assert.deepEqual(held.lifecycle.checks,{replacement:'blocked',discontinued:'blocked'});
  assert.deepEqual(held.fields,{});
 }
 assert.deepEqual(ready.before,catalogRow);
 assert.deepEqual(ready.wilminkFollowup,{jobId:wilminkJobId,ean});
 assert.equal(ready.sourceFields?.description,'Gasket');
 assert.equal(ready.sourceFields?.ean,ean);
 assert.equal(ready.sourceFields?.hs_code,'401693');
 assert.equal(ready.sourceFields?.origin,'DE');
 assert.deepEqual(ready.missingEvidenceFields,['origin','hs_code','image_url']);
 assert.deepEqual(ready.imageEvidence?.candidates,[imageUrl]);
 assert.deepEqual(ready.lifecycle.checks,{replacement:'review_required',discontinued:'review_required'});
 assert.equal(ready.lifecycle.sourceStatus,'Production discontinued');
 assert.equal(ready.lifecycle.replacementCandidates?.[0].targetIdentityVerified,false);
 assert.equal(ready.lifecycle.reviewOnly,true);
 assert.deepEqual(ready.replacements,[]);
 assert.deepEqual(ready.fields,{});
 assert.equal(ready.canonicalWrite,false);
});
