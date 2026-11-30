import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const dir=await mkdtemp(resolve('node_modules/.supplier-cursor-api-')),out=resolve(dir,'api.mjs');
await build({stdin:{contents:`export {fetchCloudMasterCursor,fetchCloudMasterGloballySorted,fetchCatalogProductSortCursor} from './apps/web/src/infrastructure/api/masterApi.ts';`,resolveDir:process.cwd(),loader:'ts'},outfile:out,bundle:true,platform:'node',format:'esm',packages:'external',plugins:[{name:'fixture',setup(b){b.onResolve({filter:/\/(appRpcApi|supabaseClient|organizationApi)$/},args=>({path:args.path.split('/').at(-1)!,namespace:'mock'}));b.onLoad({filter:/.*/,namespace:'mock'},({path})=>({loader:'js',contents:path==='appRpcApi'?`export const callAppRpc=(...a)=>globalThis.__supplierCursorTest(...a);`:path==='organizationApi'?`export const getCurrentOrgId=()=>'';`:`export const supabaseClient={};`}))}}]});
const {fetchCloudMasterCursor,fetchCloudMasterGloballySorted,fetchCatalogProductSortCursor}=await import(pathToFileURL(out).href);after(async()=>rm(dir,{recursive:true,force:true}));
const params={brandId:'brand',brand:'Mann',scope:'priced',search:'',afterCode:'001/20',expectedVersion:'v1',pageSize:50};
test('passes exact cursor and version; returns next page with unknown total',async()=>{let calls:any[]=[];(globalThis as any).__supplierCursorTest=async(...a:any[])=>{calls.push(a);return {source_version:'v1',rows:[{product_code:'001/21',cursor_code:'001/21',total_count:null}]}};
 const r=await fetchCloudMasterCursor(params);assert.deepEqual(calls[0],['report_supplier_comparison_cursor',{input_brand_id:'brand',input_after_code:'001/20',input_expected_version:'v1',input_page_size:50,input_margin_a:.1,input_margin_b:.15}]);assert.equal(r.nextCode,'001/21');assert.equal(r.rows[0].total_count_is_unknown,true);});
test('rejects changed versions, duplicate cursors and malformed pages',async()=>{for(const x of [{stale:true},{source_version:'v2',rows:[]},{source_version:'v1',rows:[{cursor_code:'001/20'}]},{source_version:'v1',rows:[{cursor_code:'X'},{cursor_code:'X'}]},{source_version:'v1',rows:[{}]},{source_version:'',rows:[]},null]){(globalThis as any).__supplierCursorTest=async()=>x;await assert.rejects(fetchCloudMasterCursor(params));}});


test('unsupported legacy searches never turn into an empty sorted result',async()=>{(globalThis as any).__supplierCursorTest=async()=>({search_not_supported:true,rows:[]});await assert.rejects(fetchCloudMasterGloballySorted({...params,search:'Filter',sort:'bestPrice',direction:'asc'}),(e:any)=>e.code==='SORT_SEARCH_UNSUPPORTED');});


test('sorted reader returns the frozen source version and rejects stale pages',async()=>{const p={...params,search:'',sort:'bestPrice',direction:'asc',expectedVersion:null};(globalThis as any).__supplierCursorTest=async()=>({source_version:'v1',rows:[{product_code:'P1',total_count:1}]});const x=await fetchCloudMasterGloballySorted(p);assert.equal(x.sourceVersion,'v1');assert.equal(x.rows.length,1);(globalThis as any).__supplierCursorTest=async()=>({stale:true,rows:[]});await assert.rejects(fetchCloudMasterGloballySorted({...p,expectedVersion:'v1'}),(e:any)=>e.code==='SUPPLIER_CURSOR_STALE');});

test('catalog cursor preserves punctuation and UUID, refuses mismatched versions and duplicated identities',async()=>{
 const p={...params,scope:'catalog',search:'',direction:'asc',pageSize:1,afterCode:'A-001',afterId:'id-1',expectedVersion:'v1'} as const;
 let calls:any[]=[];(globalThis as any).__supplierCursorTest=async(...args:any[])=>{calls.push(args);return {source_version:'v1',has_more:true,rows:[{product_code:'A.001',product_id:'id-2',total_count:null}]}};
 const x=await fetchCatalogProductSortCursor(p);assert.equal(x.nextCode,'A.001');assert.equal(x.nextId,'id-2');assert.equal(x.rows[0].total_count_is_unknown,true);
 assert.equal(calls[0][1].input_after_code,'A-001');assert.equal(calls[0][1].input_after_id,'id-1');
 for(const response of [{stale:true},{source_version:'v2',rows:[]},{source_version:'v1',rows:[{product_code:'A-001',product_id:'id-1'}]},{source_version:'v1',rows:[{product_code:'A',product_id:'id'},{product_code:'A',product_id:'id'}]},{source_version:'v1',rows:[{product_code:'A'}]}]){
  (globalThis as any).__supplierCursorTest=async()=>response;await assert.rejects(fetchCatalogProductSortCursor(p));
 }
 await assert.rejects(fetchCatalogProductSortCursor({...p,search:'Filter'}),/Unfiltered/);
});
