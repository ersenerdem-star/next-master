import {fetchSparetoSecondaryPage} from './spareto-secondary-provider.mjs';

export const VICTOR_REINZ_SPARETO_SOURCE='spareto_victor_reinz_product_catalog';
export const VICTOR_REINZ_SPARETO_ADAPTER='victor-reinz-spareto-exact-review.v1';
export const VICTOR_REINZ_SPARETO_LISTING='https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ';

export function validateVictorReinzSparetoItem(code:unknown,sourceUrl:unknown){
 if(typeof code!=='string'||!/^\d{2}-\d{5}-\d{2}$/.test(code)||
    typeof sourceUrl!=='string'||sourceUrl.length>250){
  throw Error('VICTOR_REINZ_SPARETO_ITEM_INVALID');
 }
 const match=sourceUrl.match(/^https:\/\/spareto\.com\/products\/reinz-[a-z0-9-]+\/(\d{2}-\d{5}-\d{2})$/);
 if(match?.[1]!==code)throw Error('VICTOR_REINZ_SPARETO_ITEM_INVALID');
 return {code,sourceUrl};
}

export async function readVictorReinzSparetoObservation(
 input:{code:string;sourceUrl:string},
 fetchImpl:typeof fetch,
){
 const {code,sourceUrl}=validateVictorReinzSparetoItem(input.code,input.sourceUrl);
 const raw=await fetchSparetoSecondaryPage({brand:'Victor Reinz',code,sourceUrl},{fetchImpl});
 return {
  brand:'Victor Reinz',code,sourceUrl,sourceKey:VICTOR_REINZ_SPARETO_SOURCE,
  sourceBrand:raw.sourceBrand,authority:'secondary',observedAt:raw.observedAt,fingerprint:raw.fingerprint,
  before:{},fields:{},sourceFields:raw.fields,canonicalWrite:false,
  weightEvidence:{
   shipping:raw.rawShippingWeight,shippingCandidates:raw.rawShippingWeights,
   labelledGrossKg:raw.fields.weight_kg??null,labelledNetKg:raw.labelledNetWeightKg,
  },
  fitmentEvidence:{scope:raw.fitmentScope},
  segmentEvidence:raw.segmentEvidence,
  imageEvidence:raw.imageEvidence,
  lifecycle:{...raw.lifecycle,reviewOnly:true},
  replacements:[],
 };
}
