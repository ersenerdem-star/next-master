import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const sql=await readFile(new URL('../../supabase/migrations/20261130092849_supplier_catalog_product_sort_cursor.sql',import.meta.url),'utf8');
const originalSource=await readFile(new URL('../../supabase/migrations/20261112133448_manual_supplier_price_overlay.sql',import.meta.url),'utf8');
const original=originalSource.slice(originalSource.indexOf('CREATE OR REPLACE FUNCTION public.cloud_master_page_fast('),originalSource.indexOf('-- Priced catalog view includes'));
const org='11111111-1111-4111-8111-111111111111',brand='33333333-3333-4333-8333-333333333333';
async function fixture(t){const db=new PGlite();t.after(()=>db.close());await db.exec(`
 create role anon;create role authenticated;create role service_role;create schema auth;
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
 create function public.current_profile_org_id() returns uuid language sql stable as $$select nullif(current_setting('test.org',true),'')::uuid$$;
 create function public.is_superadmin() returns boolean language sql stable as $$select false$$;
 create function public.profile_has_permission(text) returns boolean language sql stable as $$select coalesce(current_setting('test.permission',true),'')='true'$$;
 create function public.get_prepared_price_list_export_version(uuid,uuid) returns text language sql stable as $$select coalesce(nullif(current_setting('test.version',true),''),'v1')$$;
 create table public.brands(id uuid,organization_id uuid,name text);
 create function public.normalize_catalog_product_code(text) returns text language sql immutable as $$select upper(regexp_replace(btrim(coalesce($1,'')),'[[:space:]]+','','g'))$$;
 create function public.normalize_part_code(text) returns text language sql immutable as $$select regexp_replace(upper(coalesce($1,'')),'[^A-Z0-9]','','g')$$;
 create table public.catalog_products(id uuid,organization_id uuid,brand_id uuid,product_code text,description text,oem_no text,hs_code text,origin text,weight_kg numeric, normalized_code text generated always as (public.normalize_part_code(product_code)) stored, normalized_oem text generated always as (public.normalize_part_code(oem_no)) stored);
 create table public.prepared_price_catalog_versions(organization_id uuid,brand_id uuid,revision bigint);
 create table public.prepared_price_catalog_global_version(singleton boolean,revision bigint);
 create table public.suppliers(id uuid,organization_id uuid,name text,price_usage_enabled boolean);
 create table public.supplier_current_price_pointers(organization_id uuid,brand_id uuid,supplier_id uuid,release_id uuid,publication_id uuid);
 create table public.supplier_price_publications(id uuid,release_id uuid,organization_id uuid,brand_id uuid,supplier_id uuid,status text);
 create table public.supplier_price_release_rows(id bigint,release_id uuid,normalized_code text,product_code text,description text,oem_no text,buy_price numeric,valid_from date,notes text,valid_to date,row_status text,currency text);
 create table public.supplier_prices(id uuid,organization_id uuid,brand_id uuid,supplier_id uuid,product_code text,description text,oem_no text,buy_price numeric,valid_from date,notes text,valid_to date,is_active boolean,currency text);
 create schema supplier_manual_price_internal;create table supplier_manual_price_internal.entries(id uuid,organization_id uuid,brand_id uuid,supplier_id uuid,product_code text,exact_code text,description text,oem_no text,buy_price numeric,valid_from date,notes text,active boolean);
 create function public.supplier_price_usage_enabled(uuid,uuid) returns boolean language sql stable as $$select coalesce((select price_usage_enabled from public.suppliers where organization_id=$1 and id=$2),false)$$;
 insert into public.brands values('${brand}','${org}','Test');insert into public.prepared_price_catalog_global_version values(true,1);
 insert into public.prepared_price_catalog_versions values('${org}','${brand}',1);
 select set_config('test.uid','aaaaaaaa-aaaa-4aaa-8aaa-000000000099',false),set_config('test.org','${org}',false),set_config('test.permission','true',false);
 `);await db.exec(original);await db.exec(sql);return db;}

test('pages all exact codes and duplicate code UUIDs in C order both directions',async t=>{const db=await fixture(t);
 await db.query(`insert into public.catalog_products(id,organization_id,brand_id,product_code,description,oem_no,hs_code,origin,weight_kg) select md5('a'||n)::uuid,$1,$2,case n%4 when 0 then 'A+' when 1 then 'A-' when 2 then 'A.' else 'A/' end||lpad(n::text,4,'0'),'Filter',null,null,null,null from generate_series(1,120)n`,[org,brand]);
 await db.query(`insert into public.catalog_products(id,organization_id,brand_id,product_code,description) values(md5('duplicate')::uuid,$1,$2,'A-0001','Duplicate')`,[org,brand]);
 for (const dir of ['asc','desc']){
  const expected=(await db.query(`select product_code,id from public.catalog_products order by product_code collate "C" ${dir},id ${dir}`)).rows;
  let afterCode=null,afterId=null,version=null,actual=[];
  for(let page=0;page<4;page++){const x=(await db.query('select public.report_catalog_product_sort_page($1,$2,$3,$4,$5,50,.1,.15) data',[brand,dir,afterCode,afterId,version])).rows[0].data;
   assert.equal(x.has_more,page<2);version=x.source_version;actual.push(...x.rows.map(r=>({product_code:r.product_code,id:r.product_id})));
   if(x.rows.length<50)break;afterCode=x.rows.at(-1).product_code;afterId=x.rows.at(-1).product_id;
  }assert.deepEqual(actual,expected);assert.equal(actual.length,121);assert.equal(new Set(actual.map(x=>x.id)).size,121);
 }
});
test('catalog price display matches existing reader, including duplicate publication rows and exact codes',async t=>{const db=await fixture(t);
 const supplier='aaaaaaaa-aaaa-4aaa-8aaa-000000000001',release='aaaaaaaa-aaaa-4aaa-8aaa-000000000010',pub='aaaaaaaa-aaaa-4aaa-8aaa-000000000011',supplier2='bbbbbbbb-bbbb-4bbb-8bbb-000000000002',release2='bbbbbbbb-bbbb-4bbb-8bbb-000000000010',pub2='bbbbbbbb-bbbb-4bbb-8bbb-000000000011';
 await db.query(`insert into public.suppliers values($2,$1,'Supplier',true)`,[org,supplier]);
 await db.query(`insert into public.supplier_current_price_pointers values($1,$2,$3,$4,$5)`,[org,brand,supplier,release,pub]);
 await db.query(`insert into public.supplier_price_publications values($5,$4,$1,$2,$3,'published')`,[org,brand,supplier,release,pub]);
 await db.query(`insert into public.suppliers values($2,$1,'Other Supplier',true)`,[org,supplier2]);
 await db.query(`insert into public.supplier_current_price_pointers values($1,$2,$3,$4,$5)`,[org,brand,supplier2,release2,pub2]);
 await db.query(`insert into public.supplier_price_publications values($5,$4,$1,$2,$3,'published')`,[org,brand,supplier2,release2,pub2]);
 await db.query(`insert into public.supplier_price_release_rows values(9,$1,'A-0001','A-0001','Filter','OE',4,current_date,'Test',null,'accepted','EUR'),(10,$1,'A-0001','A-0001','Filter','OE',7,current_date,'Newer',null,'accepted','EUR')`,[release]);
 await db.query(`insert into public.supplier_price_release_rows values(8,$1,'A-0001','A-0001','Filter','OE',4,current_date,'Tie',null,'accepted','EUR')`,[release2]);
 await db.query(`insert into public.supplier_price_release_rows values(11,$1,'B','B','Filter',null,6,current_date-1,'Old six',null,'accepted','EUR'),(12,$1,'B','B','Filter',null,10,current_date,'New ten',null,'accepted','EUR'),(13,$1,'C','C','Filter',null,5,current_date-1,'Published tie',null,'accepted','EUR')`,[release]);
 const legacySupplier='cccccccc-cccc-4ccc-8ccc-000000000001';await db.query(`insert into public.suppliers values($2,$1,'Legacy',true)`,[org,legacySupplier]);
 await db.query(`insert into public.supplier_prices values(md5('legacy')::uuid,$1,$2,$3,'C','Filter',null,5,current_date,'Legacy tie',null,true,'EUR')`,[org,brand,legacySupplier]);
 await db.query(`insert into public.catalog_products(id,organization_id,brand_id,product_code,description,oem_no,hs_code,origin,weight_kg) values(md5('1')::uuid,$1,$2,'A-0001','Filter','OE','123','TR',1),(md5('2')::uuid,$1,$2,'A0001','Other',null,null,null,null)`,[org,brand]);
 await db.query(`insert into public.catalog_products(id,organization_id,brand_id,product_code,description) values(md5('3')::uuid,$1,$2,'B','Filter'),(md5('4')::uuid,$1,$2,'C','Filter')`,[org,brand]);
 const x=(await db.query(`select public.report_catalog_product_sort_page($1) data`,[brand])).rows[0].data.rows;
 assert.equal(x[0].product_code,'A-0001');assert.equal(Number(x[0].cheapest_price),4);assert.equal(Number(x[0].sales_a),4.4);assert.equal(x[0].notes,'Tie');assert.equal(x[0].cheapest_supplier,'Other Supplier');assert.equal(x[1].cheapest_price,null);
 assert.equal(Number(x[2].cheapest_price),6);assert.equal(x[2].notes,'Old six');assert.equal(x[3].cheapest_supplier,'Supplier');assert.equal(x[3].notes,'Published tie');
 const originalRows=(await db.query(`select * from public.cloud_master_page_fast('',$1,1,50,.1,.15)`,[brand])).rows;
 for(let i=0;i<x.length;i++)for(const key of ['product_id','product_code','cheapest_supplier','cheapest_price','second_supplier_name','second_price','price_gap','price_gap_percent','price_date','sales_a','sales_b','supplier_count','notes']){
  const normalize=value=>value instanceof Date?value.toISOString().slice(0,10):value===null?null:['cheapest_price','second_price','price_gap','price_gap_percent','sales_a','sales_b','supplier_count'].includes(key)?Number(value):String(value);
  assert.equal(normalize(x[i][key]),normalize(originalRows[i][key]),key);
 }
});
test('identity, price, date/direction fence and permission boundary fail closed',async t=>{const db=await fixture(t);
 const read=async(version=null,dir='asc')=>(await db.query('select public.report_catalog_product_sort_page($1,$2,null,null,$3,50,.1,.15) data',[brand,dir,version])).rows[0].data;
 const initial=await read();await db.exec(`update public.prepared_price_catalog_versions set revision=2`);assert.equal((await read(initial.source_version)).stale,true);
 const updated=await read();assert.equal((await read(updated.source_version,'desc')).stale,true);
 await db.exec(`select set_config('test.version','v2',false)`);assert.equal((await read(updated.source_version)).stale,true);
 await assert.rejects(db.query(`select public.report_catalog_product_sort_page($1,'bogus')`,[brand]),/SORT_INPUT_INVALID/);
 await assert.rejects(db.query(`select public.report_catalog_product_sort_page('aaaaaaaa-aaaa-4aaa-8aaa-000000000099')`),/BRAND_INVALID/);
 await db.exec(`select set_config('test.permission','false',false)`);await assert.rejects(read(),/ACCESS_DENIED/);
});

test('anonymous execution denied and another tenant cannot request the brand',async t=>{const db=await fixture(t);
 await db.exec('set role anon');await assert.rejects(db.query('select public.report_catalog_product_sort_page($1)',[brand]),/permission denied/);await db.exec('reset role');
 await db.exec(`select set_config('test.org','bbbbbbbb-bbbb-4bbb-8bbb-000000000001',false)`);await assert.rejects(db.query('select public.report_catalog_product_sort_page($1)',[brand]),/BRAND_INVALID/);
});

test('UUID and product code changes atomically fence catalog pages without touching the shared price revision',async t=>{const db=await fixture(t);
 await db.query(`insert into public.catalog_products(id,organization_id,brand_id,product_code,description) values(md5('old')::uuid,$1,$2,'A-1','Filter')`,[org,brand]);
 const before=(await db.query(`select public.report_catalog_product_sort_page($1) data`,[brand])).rows[0].data;
 await db.query(`update public.catalog_products set description='Changed description' where organization_id=$1 and brand_id=$2`,[org,brand]);
 assert.equal((await db.query(`select public.report_catalog_product_sort_page($1,'asc',null,null,$2) data`,[brand,before.source_version])).rows[0].data.stale,undefined);
 await db.query(`update public.catalog_products set id=md5('new')::uuid,product_code='A/1' where organization_id=$1 and brand_id=$2`,[org,brand]);
 const next=(await db.query(`select public.report_catalog_product_sort_page($1,'asc',null,null,$2) data`,[brand,before.source_version])).rows[0].data;
 assert.equal(next.stale,true);
 assert.equal(Number((await db.query('select revision from public.prepared_price_catalog_versions where organization_id=$1 and brand_id=$2',[org,brand])).rows[0].revision),1);
 assert.equal(Number((await db.query('select revision from catalog_comparison_private.identity_uuid_versions where singleton')).rows[0].revision),2);
 await db.exec(`begin;update public.catalog_products set id=md5('rolled-back')::uuid;rollback`);
 assert.equal(Number((await db.query('select revision from catalog_comparison_private.identity_uuid_versions where singleton')).rows[0].revision),2);
});
