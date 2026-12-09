import {supabaseClient} from './supabaseClient';
import {getCurrentOrgId} from './organizationApi';
import {parseReleaseAudit, type ReleaseReviewRow, type ReleaseIssueRow} from '../../shared/supplierReleaseReview';

export type ReleaseReviewCursor={createdAt:string;id:string};
export type ReleaseIssueCursor={sourceRowNumber:number;id:number};
const uuid=(value:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const pageSize=25;
const releaseColumns='id,brand_id,supplier_id,status,created_at,updated_at,total_rows,processed_rows,accepted_rows,rejected_rows,warning_rows,conflict_rows,error_code,error_message,brand_identity_audit';
const one=<T>(value:T|T[]|null|undefined):T|undefined=>Array.isArray(value)?value[0]:value??undefined;
const scopeKey=(supplierId:string,brandId:string)=>`${supplierId}:${brandId}`;
const relationName=(value:unknown)=>{
  const item=one(value);
  return item&&typeof item==='object'&&'name' in item&&typeof item.name==='string'?item.name:'—';
};
const countOrNull=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
const textOrNull=(value:unknown)=>typeof value==='string'&&value.length<=1000?value:null;

type ReleaseRecord={
  id:string;supplier_id:string;brand_id:string;status:string;created_at:string;updated_at:string;
  total_rows:number;processed_rows:number;accepted_rows:unknown;rejected_rows:unknown;warning_rows:unknown;conflict_rows:unknown;
  error_code:unknown;error_message:unknown;brand_identity_audit:unknown;brands:unknown;suppliers:unknown;
};

function releaseReviewRow(r:ReleaseRecord,current:boolean):ReleaseReviewRow {
  if(countOrNull(r.total_rows)===null||countOrNull(r.processed_rows)===null)throw new Error('Invalid release counts');
  return {id:r.id,brandId:r.brand_id,supplierId:r.supplier_id,brand:relationName(r.brands),supplier:relationName(r.suppliers),status:r.status,
    createdAt:r.created_at,updatedAt:r.updated_at,totalRows:r.total_rows,processedRows:r.processed_rows,
    acceptedRows:countOrNull(r.accepted_rows),rejectedRows:countOrNull(r.rejected_rows),warningRows:countOrNull(r.warning_rows),conflictRows:countOrNull(r.conflict_rows),
    errorCode:textOrNull(r.error_code),errorMessage:textOrNull(r.error_message),audit:parseReleaseAudit(r.brand_identity_audit,r.brand_id),current};
}

export async function fetchSupplierReleaseReviewPage(
  cursor:ReleaseReviewCursor|null,
  signal:AbortSignal,
  filters:{brandSearch?:string;supplierId?:string;fromDate?:string;toDate?:string}={},
  includeActive=false
):Promise<{rows:ReleaseReviewRow[];activeRows?:ReleaseReviewRow[];next:ReleaseReviewCursor|null}> {
  const org=await getCurrentOrgId();
  if(signal.aborted) throw new DOMException('Cancelled','AbortError');
  let query=supabaseClient.from('supplier_price_releases').select(`${releaseColumns},${filters.brandSearch?.trim()?'brands!inner(name)':'brands(name)'},suppliers(name)`)
    .eq('organization_id',org).order('created_at',{ascending:false}).order('id',{ascending:false}).limit(pageSize+1);
  if(filters.brandSearch?.trim()) query=query.ilike('brands.name',`%${filters.brandSearch.trim().replace(/[\\%_]/g,'\\$&')}%`);
  if(filters.supplierId){
    if(!uuid(filters.supplierId)) throw new Error('Invalid supplier filter');
    query=query.eq('supplier_id',filters.supplierId);
  }
  for(const date of [filters.fromDate,filters.toDate]) if(date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date filter');
  if(filters.fromDate) query=query.gte('created_at',`${filters.fromDate}T00:00:00+03:00`);
  if(filters.toDate) query=query.lte('created_at',`${filters.toDate}T23:59:59.999+03:00`);
  if(cursor){
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor.id)
      || !/^\d{4}-\d\d-\d\dT[0-9:.]+(?:Z|[+-]\d\d:\d\d)$/.test(cursor.createdAt)
      || !Number.isFinite(Date.parse(cursor.createdAt))) throw new Error('Invalid release cursor');
    query=query.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`);
  }
  const releases=await query.abortSignal(signal);
  if(releases.error) throw new Error('Release review status could not be verified.');
  const data=releases.data||[];
  const page=data.slice(0,pageSize);
  const current=new Set<string>();
  const activeRows:ReleaseReviewRow[]=[];
  if(page.length&&includeActive){
    const scopes=new Map(page.map(row=>[scopeKey(row.supplier_id,row.brand_id),row]));
    const scopeFilters=[...scopes.values()].map(({supplier_id,brand_id})=>{
      if(!uuid(supplier_id)||!uuid(brand_id))throw new Error('Invalid release scope');
      return `and(supplier_id.eq.${supplier_id},brand_id.eq.${brand_id})`;
    });
    // Fetch complete current release summaries with their publication pointers,
    // including active releases older than this page's upload window.
    const pointers=await supabaseClient.from('supplier_current_price_pointers')
      .select(`release_id,brand_id,supplier_id,supplier_price_publications!inner(status),supplier_price_releases!supplier_current_price_pointers_release_id_fkey(${releaseColumns},brands(name),suppliers(name))`)
      .eq('organization_id',org).or(scopeFilters.join(',')).limit(scopes.size).abortSignal(signal);
    if(pointers.error)throw new Error('Release review status could not be verified.');
    for(const pointer of pointers.data??[]){
      const active=one(pointer.supplier_price_releases as unknown as ReleaseRecord|ReleaseRecord[]|null);
      if(one(pointer.supplier_price_publications as unknown as {status:string}|{status:string}[])?.status!=='published'
        ||active?.status!=='published'||active.id!==pointer.release_id
        ||active.brand_id!==pointer.brand_id||active.supplier_id!==pointer.supplier_id
        ||!scopes.has(scopeKey(active.supplier_id,active.brand_id))||current.has(active.id))continue;
      current.add(active.id);
      activeRows.push(releaseReviewRow(active,true));
    }
  }else if(page.length){
    const pointers=await supabaseClient.from('supplier_current_price_pointers')
      .select('release_id,supplier_price_publications!inner(status)').eq('organization_id',org)
      .in('release_id',page.map(row=>row.id)).abortSignal(signal);
    if(pointers.error)throw new Error('Release review status could not be verified.');
    for(const pointer of pointers.data??[]){
      if(one(pointer.supplier_price_publications as unknown as {status:string}|{status:string}[])?.status==='published')current.add(pointer.release_id);
    }
  }
  const rows=page.map(r=>releaseReviewRow(r,current.has(r.id)));
  const last=rows.at(-1);
  return {rows,next:data.length>pageSize&&last?{id:last.id,createdAt:last.createdAt}:null,...(includeActive?{activeRows}:{})};
}

export async function fetchSupplierReleaseIssuePage(releaseId:string,cursor:ReleaseIssueCursor|null,signal:AbortSignal):Promise<{rows:ReleaseIssueRow[];next:ReleaseIssueCursor|null}> {
  const org=await getCurrentOrgId();
  if(signal.aborted) throw new DOMException('Cancelled','AbortError');
  if(!uuid(releaseId)) throw new Error('Invalid release id');
  if(cursor && (!Number.isSafeInteger(cursor.sourceRowNumber)||cursor.sourceRowNumber<0||!Number.isSafeInteger(cursor.id)||cursor.id<0)) throw new Error('Invalid issue cursor');
  let query=supabaseClient.from('supplier_price_release_rows')
    .select('id,source_row_number,product_code,buy_price,row_status,error_code,error_message,supplier_price_releases!inner(organization_id)')
    .eq('supplier_price_releases.organization_id',org).eq('release_id',releaseId)
    .or('row_status.neq.accepted,row_status.is.null')
    .order('source_row_number',{ascending:true}).order('id',{ascending:true}).limit(51);
  if(cursor) query=query.or(`source_row_number.gt.${cursor.sourceRowNumber},and(source_row_number.eq.${cursor.sourceRowNumber},id.gt.${cursor.id})`);
  const result=await query.abortSignal(signal);
  if(result.error) throw new Error('Release issue details could not be verified.');
  const data=result.data||[];
  const toSafeInt=(v:unknown)=>{
    const n=typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):NaN;
    return Number.isSafeInteger(n)&&n>=0?n:null;
  };
  const text=(v:unknown,max:number)=>typeof v==='string'&&v.length<=max?v:null;
  const rows:ReleaseIssueRow[]=data.slice(0,50).map(r=>{
    const id=toSafeInt(r.id), sourceRowNumber=toSafeInt(r.source_row_number);
    if(id===null||sourceRowNumber===null) throw new Error('Invalid issue row');
    const price=typeof r.buy_price==='number'&&Number.isFinite(r.buy_price) ? String(r.buy_price)
      : typeof r.buy_price==='string'&&r.buy_price.length<=100 ? r.buy_price : null;
    return {id,sourceRowNumber,productCode:text(r.product_code,200),buyPrice:price,
      rowStatus:text(r.row_status,40)||'unknown',errorCode:text(r.error_code,120),errorMessage:text(r.error_message,1000)};
  });
  const last=rows.at(-1);
  return {rows,next:data.length>50&&last?{sourceRowNumber:last.sourceRowNumber,id:last.id}:null};
}
