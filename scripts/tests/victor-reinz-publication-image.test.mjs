import assert from 'node:assert/strict';
import test from 'node:test';
import {validateVictorReinzSparetoItem,verifyVictorReinzPublicationImage} from '../../netlify/functions/_shared/catalog/victor-reinz-spareto-review.mts';

const url='https://cdn.spareto.com/variants/images_webp/001/767/537/original/02-53640-02-46063908.webp?1793306586';
const observation={
 code:'02-53640-02',
 fingerprint:'a'.repeat(64),
 imageEvidence:{scope:'primary_product_meta',candidates:[url]},
};

test('the autonomous publication receipt binds a successful HEAD to the exact article and observation',async()=>{
 const verified=await verifyVictorReinzPublicationImage(observation,async(input,options)=>{
  assert.equal(input,url);
  assert.equal(options.method,'HEAD');
  assert.equal(options.redirect,'error');
  return {status:200,url,headers:new Headers({'content-type':'image/webp'})};
 });
 assert.deepEqual(verified,{policy:'victor-reinz-image-head.v1',status:'verified',url,fingerprint:observation.fingerprint});
});

test('ambiguous photo, different article, HTML and redirects do not authorize publication',async()=>{
 const never=()=>assert.fail('unexpected outbound request');
 assert.equal(await verifyVictorReinzPublicationImage({...observation,code:'02-53640-03'},never),undefined);
 assert.equal(await verifyVictorReinzPublicationImage({...observation,imageEvidence:{...observation.imageEvidence,candidates:[url,url]}},never),undefined);
 for(const response of [
  {status:403,url,headers:new Headers({'content-type':'image/webp'})},
  {status:200,url,headers:new Headers({'content-type':'text/html'})},
  {status:200,url:url+'1',headers:new Headers({'content-type':'image/webp'})},
 ]){
  assert.equal(await verifyVictorReinzPublicationImage(observation,async()=>response),undefined);
 }
});

test('both known Victor Reinz product URL forms require the identical article number',()=>{
 const alternate='https://spareto.com/products/victor-reinz-seal/02-53640-02';
 assert.deepEqual(validateVictorReinzSparetoItem(observation.code,alternate),{code:observation.code,sourceUrl:alternate});
 assert.throws(()=>validateVictorReinzSparetoItem('02-53640-03',alternate),/VICTOR_REINZ_SPARETO_ITEM_INVALID/);
});
