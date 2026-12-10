import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readVictorReinzSparetoObservation} from '../../netlify/functions/_shared/catalog/victor-reinz-spareto-review.mts';

const code = '11-33992-01';
const sourceUrl = 'https://spareto.com/products/reinz-gasket/'+code;
const expectedEan = '4026634412053';
const otherEan = '4026634293997';
const image = 'https://cdn.spareto.com/variants/images/000/516/271/original/product.jpg';
const replacementCode = '11-33992-02';
const replacementPath = '/products/reinz-gasket/'+replacementCode;

function product(eans:string[], excerpt=''){
 const barcodes = eans.map(ean=>`<meta content="${ean}" itemprop="gtin13">`).join('');
 return `<div itemtype="https://schema.org/Product">
 <meta content="${image}" itemprop="image">
 ${barcodes}
 <h1><meta content="VICTOR REINZ" itemprop="name"><span itemprop="mpn">${code}</span><span itemprop="name">Gasket</span></h1>
 ${excerpt}
 <section id="nav-alternatives"><meta content="${otherEan}" itemprop="gtin13">Unrelated product</section>
 </div>`;
}

function sourcePage(html:string){
 let requests = 0;
 const fetchPage:typeof fetch = async (url, options)=>{
  requests++;
  assert.equal(url,sourceUrl);
  assert.equal(options?.redirect,'error');
  return new Response(html);
 };
 return {fetchPage,requests:()=>requests};
}

test('cross-source Victor Reinz review accepts one unique matching primary GTIN', async()=>{
 const page = sourcePage(product([expectedEan,expectedEan]));
 const reviewed = await readVictorReinzSparetoObservation({code,sourceUrl,expectedEan},page.fetchPage);
 assert.equal(reviewed.sourceFields.ean,expectedEan);
 assert.deepEqual(reviewed.imageEvidence,{scope:'primary_product_meta',candidates:[image]});
 assert.deepEqual(reviewed.fields,{});
 assert.equal(reviewed.canonicalWrite,false);
 assert.equal(page.requests(),1);
});

test('cross-source review holds a missing, conflicting or ambiguous primary GTIN', async()=>{
 const cases = [
  {eans:[],reason:'SPARETO_EAN_IDENTITY_UNVERIFIED'},
  {eans:[otherEan],reason:'SPARETO_EAN_IDENTITY_CONFLICT'},
  {eans:[expectedEan,otherEan],reason:'SPARETO_EAN_IDENTITY_CONFLICT'},
 ];
 for(const {eans,reason} of cases){
  const page = sourcePage(product(eans));
  await assert.rejects(readVictorReinzSparetoObservation({code,sourceUrl,expectedEan},page.fetchPage),{message:reason});
  assert.equal(page.requests(),1);
 }
});

test('an exact review without a supplied GTIN expectation keeps existing behavior', async()=>{
 const cases = [
  {eans:[],ean:undefined}, {eans:[otherEan],ean:otherEan}, {eans:[expectedEan,otherEan],ean:undefined},
 ];
 for(const {eans,ean} of cases){
  const page = sourcePage(product(eans));
  const reviewed = await readVictorReinzSparetoObservation({code,sourceUrl},page.fetchPage);
  assert.equal(reviewed.sourceFields.ean,ean);
  assert.equal(reviewed.canonicalWrite,false);
 }
});

test('matching cross-source identity keeps replacements and availability in review without a second request', async()=>{
 const page = sourcePage(product([expectedEan],`<p>No longer deliverable by the manufacturer</p>
 <p>Product has been replaced by: <a href="${replacementPath}">${replacementCode}</a></p>`));
 const reviewed = await readVictorReinzSparetoObservation({code,sourceUrl,expectedEan},page.fetchPage);
 assert.equal(reviewed.lifecycle.reviewOnly,true);
 assert.equal(reviewed.lifecycle.checks.replacement,'review_required');
 assert.equal(reviewed.lifecycle.availabilitySignal,'No longer deliverable by the manufacturer');
 assert.equal(reviewed.lifecycle.sourceStatus,null);
 assert.deepEqual(reviewed.lifecycle.replacementCandidates,[{
  oldCode:code,targetLabel:replacementCode,targetUrl:new URL(replacementPath,sourceUrl).href,targetIdentityVerified:false,
 }]);
 assert.deepEqual(reviewed.replacements,[]);
 assert.equal(page.requests(),1);

 const production = sourcePage(product([expectedEan],'<p>Production discontinued</p>'));
 const stopped = await readVictorReinzSparetoObservation({code,sourceUrl,expectedEan},production.fetchPage);
 assert.equal(stopped.lifecycle.reviewOnly,true);
 assert.equal(stopped.lifecycle.checks.discontinued,'review_required');
 assert.equal(stopped.lifecycle.sourceStatus,'Production discontinued');
 assert.equal(stopped.lifecycle.availabilitySignal,undefined);
 assert.deepEqual(stopped.fields,{});
});
