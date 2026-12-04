import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runBrandJob} from '../../netlify/functions/_shared/catalog/brand-job-worker.mts';

test('GKN processes a leased approved snapshot through the database without a web provider', async () => {
 const calls=[];
 const db={
  async rpc(name,args){
   calls.push([name,args]);
   if(name==='claim_catalog_brand_job')return {data:{
    id:'job',lease_token:'lease',next_index:5,manifest:{adapter:'gkn-approved-snapshot.v1'},
   }};
   if(calls.length===2)return {data:{claimed:true,status:'running',nextIndex:10}};
   return {data:{claimed:true,status:'completed',processed:6,changed:0}};
  },
  from(){assert.fail('The approved snapshot must use the bounded worker RPC');},
 };
 const result=await runBrandJob({
  db,organizationId:'org',jobId:'job',
  providerFactory(){assert.fail('GKN snapshot processing must not call an online catalog');},
 });
 assert.deepEqual(calls,[
  ['claim_catalog_brand_job',{input_org:'org',input_job:'job'}],
  ['run_catalog_gkn_approved_snapshot_batch',{input_org:'org',input_job:'job',input_token:'lease'}],
  ['run_catalog_gkn_approved_snapshot_batch',{input_org:'org',input_job:'job',input_token:'lease'}],
 ]);
 assert.deepEqual(result,{claimed:true,status:'completed',processed:6,changed:0});
});
