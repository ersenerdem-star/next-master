import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readVictorReinzSparetoObservation,reuseRecentVictorReinzObservation,validateVictorReinzSparetoItem}
 from '../../netlify/functions/_shared/catalog/victor-reinz-spareto-review.mts';

const code='04-10102-01';
const sourceUrl='https://spareto.com/products/reinz-mounting-kit-charger/'+code;
const photo='https://cdn.spareto.com/variants/images_webp/000/516/271/original/04-10102-01-84717895.webp?1793306638';
const row=(name:string,value:string)=>`<tr><td>${name}</td><td>${value}</td></tr>`;
const product=(brand='VICTOR REINZ',details='')=>`<div itemtype="https://schema.org/Product">
 <meta content="${photo}" itemprop="image">
 <h1><meta content="${brand}" itemprop="name"><span itemprop="mpn">${code}</span><span itemprop="name">Mounting Kit, charger</span></h1>
 <table>${row('Customs Code','841490')}${row('Country of Origin','Germany')}${row('Weight','0.129 Kg')}${details}</table>
 <section id="nav-oe"><h3>OE Numbers</h3><a href="/oe/7700107795">77 00 107 795</a></section>
 <section id="nav-vehicles"><div data-controller="collapse"><div style="font-weight: bold">RENAULT</div><turbo-frame src="${sourceUrl}/fitment?model_name=MASTER"></turbo-frame></div></section>
 <section id="nav-alternatives">Production discontinued. Product has been replaced by: <a href="/products/elring-other/01-23456-78">01-23456-78</a></section>
 </div>`;

test('Victor Reinz exact source retains logistics, OE, fitment and primary photo as review evidence',async()=>{
 const result=await readVictorReinzSparetoObservation({code,sourceUrl},async (url,options)=>{
  assert.equal(url,sourceUrl);
  assert.equal(options?.redirect,'error');
  return new Response(product());
 });
 assert.equal(result.sourceFields.origin,'DE');
 assert.equal(result.sourceFields.hs_code,'841490');
 assert.equal(result.sourceFields.oem_no,'77 00 107 795');
 assert.equal(result.sourceFields.vehicle_model,'RENAULT MASTER');
 assert.equal(result.sourceFields.market_segment,undefined);
 assert.deepEqual(result.weightEvidence,{shipping:'0.129 Kg',shippingCandidates:['0.129 Kg'],labelledGrossKg:null,labelledNetKg:null});
 assert.deepEqual(result.imageEvidence.candidates,[photo]);
 assert.deepEqual(result.lifecycle.checks,{replacement:'no_explicit_signal',discontinued:'no_explicit_signal'});
 assert.deepEqual(result.fields,{});
 assert.equal(result.canonicalWrite,false);
});

test('Victor Reinz keeps explicitly labelled net and gross weights distinct',async()=>{
 const result=await readVictorReinzSparetoObservation({code,sourceUrl},
  async()=>new Response(product('VICTOR REINZ',row('Net Weight','75 g')+row('Gross Weight','0.1 kg')+row('Vehicle Class','Passenger Car'))));
 assert.equal(result.weightEvidence.labelledNetKg,0.075);
 assert.equal(result.weightEvidence.labelledGrossKg,0.1);
 assert.equal(result.sourceFields.market_segment,'pc');
});

test('Victor Reinz rejects altered punctuation, unrelated brands and non-exact paths',async()=>{
 for(const [part,url] of [['041010201',sourceUrl],[code,sourceUrl+'?ref=1'],[code,sourceUrl.replace('/reinz-','/elring-')]]){
  assert.throws(()=>validateVictorReinzSparetoItem(part,url),/ITEM_INVALID/);
 }
 await assert.rejects(readVictorReinzSparetoObservation({code,sourceUrl},async()=>new Response(product('ELRING'))),
  /SPARETO_EXACT_IDENTITY_MISMATCH/);
});

test('secondary checks only reuse fresh exact review receipts, never prior Wilmink observations',async()=>{
 const now=Date.now(),ean='4026635037200';
 const original=await readVictorReinzSparetoObservation({code,sourceUrl},async()=>new Response(product()));
 const observation={...original,observedAt:new Date(now-3000).toISOString(),sourceFields:{...original.sourceFields,ean},
  wilminkReview:{status:'verified'}};
 const input={receipt:{state:'reviewed',observation},code,sourceUrl,expectedEan:ean,priorJobId:'prior',now};
 const reused=reuseRecentVictorReinzObservation(input);
 assert.equal(reused?.sourceFields.ean,ean);
 assert.deepEqual(reused?.primaryEvidence,{mode:'recent_review',jobId:'prior'});
 assert.equal(reused?.wilminkReview,undefined);
 assert.equal(reuseRecentVictorReinzObservation({...input,now:now+61*60*1000}),null);
 assert.equal(reuseRecentVictorReinzObservation({...input,expectedEan:'4026634293997'}),null);
 assert.equal(reuseRecentVictorReinzObservation({...input,sourceUrl:sourceUrl+'/changed'}),null);
});
