import {fetchSparetoSecondaryPage} from './spareto-secondary-provider.mjs';

export const VICTOR_REINZ_SPARETO_SOURCE='spareto_victor_reinz_product_catalog';
export const VICTOR_REINZ_SPARETO_ADAPTER='victor-reinz-spareto-exact-review.v1';
export const VICTOR_REINZ_SPARETO_LISTING='https://spareto.com/products?utf8=%E2%9C%93&sort_by=&brand%5B%5D=VICTOR%20REINZ';

export function validateVictorReinzSparetoItem(code:unknown,sourceUrl:unknown){
 if(typeof code!=='string'||!/^\d{2}-\d{5}-\d{2}$/.test(code)||
    typeof sourceUrl!=='string'||sourceUrl.length>250){
  throw Error('VICTOR_REINZ_SPARETO_ITEM_INVALID');
 }
 const match=sourceUrl.match(/^https:\/\/spareto\.com\/products\/(?:victor-)?reinz-[a-z0-9-]+\/(\d{2}-\d{5}-\d{2})$/);
 if(match?.[1]!==code)throw Error('VICTOR_REINZ_SPARETO_ITEM_INVALID');
 return {code,sourceUrl};
}

export async function readVictorReinzSparetoObservation(
 input:{code:string;sourceUrl:string;expectedEan?:string},
 fetchImpl:typeof fetch,
){
 const {code,sourceUrl}=validateVictorReinzSparetoItem(input.code,input.sourceUrl);
 const raw=await fetchSparetoSecondaryPage({brand:'Victor Reinz',code,sourceUrl},{fetchImpl});
 const expectedEan=input.expectedEan?.trim();
 if(expectedEan){
  // Cross-source verification requires the product page to supply one unique GTIN.
  // A match among several distinct GTINs does not establish that identity.
  if(!raw.eanCandidates.length)throw Error('SPARETO_EAN_IDENTITY_UNVERIFIED');
  if(raw.eanCandidates.length!==1||raw.eanCandidates[0]!==expectedEan)throw Error('SPARETO_EAN_IDENTITY_CONFLICT');
 }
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

export function reuseRecentVictorReinzObservation({
 receipt,code,sourceUrl,expectedEan,priorJobId,now=Date.now(),
}: {receipt:any;code:string;sourceUrl:string;expectedEan:string;priorJobId:string;now?:number}){
 const previous=receipt?.observation;
 const age=now-Date.parse(previous?.observedAt??'');
 if(receipt?.state!=='reviewed'||previous?.brand!=='Victor Reinz'||previous.code!==code
   ||previous.sourceKey!==VICTOR_REINZ_SPARETO_SOURCE||previous.sourceUrl!==sourceUrl
   ||previous.canonicalWrite!==false||previous.unavailable||!expectedEan||previous.sourceFields?.ean!==expectedEan
   ||!/^[a-f0-9]{64}$/.test(previous.fingerprint??'')||!Number.isFinite(age)||age<0||age>60*60*1000){
  return null;
 }
 const {wilminkReview:_,...spareto}=previous;
 return {...spareto,primaryEvidence:{mode:'recent_review',jobId:priorJobId}};
}

export async function verifyVictorReinzPublicationImage(
 observation:{code:string;fingerprint:string;imageEvidence?:{scope:string;candidates:string[]}},
 fetchImpl:typeof fetch,
){
 const evidence=observation.imageEvidence;
 if(evidence?.scope!=='primary_product_meta'||evidence.candidates.length!==1||
    !/^\d{2}-\d{5}-\d{2}$/.test(observation.code)||!(/^[a-f0-9]{64}$/).test(observation.fingerprint))return;
 const url=evidence.candidates[0];
 const path=new RegExp('^https://cdn[.]spareto[.]com/variants/images(?:_webp)?/[A-Za-z0-9/_-]*/'+
  observation.code+'(?:[-_][A-Za-z0-9_-]+)?[.](?:jpe?g|png|webp)(?:[?][0-9]+)?$','i');
 if(!path.test(url)||/(?:placeholder|no[-_]?image|default)/i.test(url))return;
 const response=await fetchImpl(url,{method:'HEAD',redirect:'error',signal:AbortSignal.timeout(2500)});
 const mediaType=response.headers.get('content-type');
 if(response.status!==200||response.url!==url||!/^image\/(?:jpeg|jpg|png|webp)(?:;|$)/i.test(mediaType??''))return;
 return {policy:'victor-reinz-image-head.v1',status:'verified',url,fingerprint:observation.fingerprint};
}
