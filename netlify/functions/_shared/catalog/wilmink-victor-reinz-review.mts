import {CatalogSourceDeferred} from './source-request-budget.mts';
import {
 parseWilminkProduct,readWilminkHtml,WILMINK_VICTOR_REINZ_SOURCE,wilminkProductUrl,
} from './wilmink-kolbenschmidt.mjs';

type Source={
 source_key:string; is_active:boolean; license_posture:string; robots_posture:string;
 rate_limit_posture:string; credential_boundary:string;
 metadata?:{allowed_brands?:string[];automated_read_only_approved?:boolean;internal_observation_allowed?:boolean;
  automatic_apply?:boolean;public_republication?:boolean;
  victor_reinz_secondary_products?:Record<string,{url:string;ean:string}>};
};

export async function readVictorReinzWilminkReview({
 code,sparetoEan,source,fetchImpl,
}: {code:string;sparetoEan?:string;source:Source|null;fetchImpl:typeof fetch}){
 const configured=source?.metadata?.victor_reinz_secondary_products?.[code];
 if(!configured)return undefined;
 const unavailable=(reason:string)=>({status:'unavailable',reason,canonicalWrite:false as const});
 if(source?.source_key!==WILMINK_VICTOR_REINZ_SOURCE||!source.is_active
   ||!['allowed','internal_review_required'].includes(source.license_posture)
   ||source.robots_posture!=='allowed'||source.rate_limit_posture!=='bounded'||source.credential_boundary!=='none'
   ||source.metadata?.allowed_brands?.length!==1||source.metadata.allowed_brands[0]!=='Victor Reinz'
   ||source.metadata.automated_read_only_approved!==true||source.metadata.internal_observation_allowed!==true
   ||source.metadata.automatic_apply!==false||source.metadata.public_republication!==false){
  return unavailable('WILMINK_VICTOR_REINZ_SOURCE_UNAVAILABLE');
 }
 if(!sparetoEan||configured.ean!==sparetoEan)return unavailable('WILMINK_VICTOR_REINZ_EAN_CONFLICT');
 try{
  const sourceUrl=wilminkProductUrl(configured.url);
  const html=await readWilminkHtml(sourceUrl,{fetchImpl});
  const reviewed=parseWilminkProduct(html,{sourceUrl,expectedCode:code,expectedBrand:'Victor Reinz'});
  if(reviewed.fields.ean!==sparetoEan)return unavailable('WILMINK_VICTOR_REINZ_EAN_CONFLICT');
  const packaging=reviewed.technicalAttributes.find(([name])=>name==='Packaging weight (kg)')?.[1]??'';
  const packagingWeight=/^\d+(?:[.,]\d+)?$/.test(packaging)?Number(packaging.replace(',','.')):null;
  return {
   status:'verified',sourceUrl,sourceSku:reviewed.sourceSku,ean:reviewed.fields.ean,
   packagingWeightKg:packagingWeight&&Number.isFinite(packagingWeight)?packagingWeight:null,
   sourceFields:reviewed.fields,fingerprint:reviewed.fingerprint,observedAt:reviewed.observedAt,
   canonicalWrite:false as const,
  };
 }catch(error){
  if(error instanceof CatalogSourceDeferred)return unavailable('WILMINK_SOURCE_BUDGET_WAIT');
  const reason=error instanceof Error&&/^WILMINK_[A-Z0-9_]+$/.test(error.message)
   ?error.message:'WILMINK_VICTOR_REINZ_READ_FAILED';
  return unavailable(reason);
 }
}
