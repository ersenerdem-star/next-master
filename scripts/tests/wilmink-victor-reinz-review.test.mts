import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readVictorReinzWilminkReview} from '../../netlify/functions/_shared/catalog/wilmink-victor-reinz-review.mts';

const code='02-53640-02',ean='4026634412053';
const sourceUrl='https://www.wilminkengineparts.com/en/gasket-kit-cylinder-head/wg1102919';
const source={
 source_key:'wilmink_victor_reinz_product_catalog',is_active:true,license_posture:'allowed',
 robots_posture:'allowed',rate_limit_posture:'bounded',credential_boundary:'none',
 metadata:{
  allowed_brands:['Victor Reinz'],automated_read_only_approved:true,internal_observation_allowed:true,
  automatic_apply:false,public_republication:false,victor_reinz_secondary_products:{[code]:{url:sourceUrl,ean}},
 },
};
const doc=(brand:string,article:string,gtin:string)=>`<script type="application/ld+json">${JSON.stringify({
 '@type':'Product',brand:{name:brand},mpn:article,gtin,sku:'WG1102919',offers:{url:sourceUrl},
})}</script>
<div id="specs"><table>
<tr><th>Brand</th><td>${brand}</td></tr><tr><th>Article number</th><td>WG1102919</td></tr>
<tr><th>External article number</th><td>${article}</td></tr><tr><th>EAN</th><td>${gtin}</td></tr>
<tr><th>Packaging weight (kg)</th><td>0,660</td></tr></table></div>
<h2>${brand} - Gasket Kit</h2><div id="references"><h3>OE Numbers</h3>
<span class="search-value">11400-69853</span><h3>Cross-references</h3><span class="search-value">related</span></div>`;
const response=(html:string)=>new Response(html,{headers:{'content-type':'text/html; charset=UTF-8'}});

test('Wilmink matches Victor Reinz branded primary code and Spareto GTIN, keeping packaging separate',async()=>{
 const out=await readVictorReinzWilminkReview({code,sparetoEan:ean,source,fetchImpl:async (url,options)=>{
  assert.equal(url,sourceUrl);
  assert.equal(options?.redirect,'manual');
  return response(doc('Reinz',code,ean));
 }});
 assert.equal(out?.status,'verified');
 if(out?.status!=='verified')assert.fail('Expected a verified receipt');
 assert.equal(out.sourceSku,'WG1102919');
 assert.equal(out.packagingWeightKg,0.66);
 assert.equal(out.sourceFields.weight_kg,undefined);
 assert.equal(out.sourceFields.oem_no,'11400-69853');
 assert.equal(out.canonicalWrite,false);
});

test('missing approval, unknown mappings and a changed primary barkod make no request',async()=>{
 const fetchImpl:typeof fetch=async()=>assert.fail('Must not fetch unapproved evidence');
 assert.equal(await readVictorReinzWilminkReview({code:'04-10102-01',sparetoEan:ean,source,fetchImpl}),undefined);
 assert.equal((await readVictorReinzWilminkReview({code,sparetoEan:'0000000000000',source,fetchImpl}))?.reason,'WILMINK_VICTOR_REINZ_EAN_CONFLICT');
 assert.equal((await readVictorReinzWilminkReview({code,sparetoEan:ean,source:{...source,is_active:false},fetchImpl}))?.reason,'WILMINK_VICTOR_REINZ_SOURCE_UNAVAILABLE');
});

test('a listed URL with a new GTIN is held and package data is withheld',async()=>{
 const out=await readVictorReinzWilminkReview({code,sparetoEan:ean,source,
  fetchImpl:async()=>response(doc('Reinz',code,'4026634293997'))});
 assert.deepEqual(out,{status:'unavailable',reason:'WILMINK_VICTOR_REINZ_EAN_CONFLICT',canonicalWrite:false});
});
