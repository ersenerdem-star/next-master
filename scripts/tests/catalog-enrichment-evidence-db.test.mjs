import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const org = id(1), brand = id(2), product = id(3), otherProduct = id(4);
const code = '81-11111-00', document = 'https://example.org/catalog#page=5';
const migration = name => readFile(new URL(`../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');

async function fixture() {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.role() returns text language sql as $$
      select current_setting('request.jwt.claim.role',true)
    $$;
    create function current_profile_role() returns text language sql as $$ select 'superadmin'::text $$;
    create function current_profile_org_id() returns uuid language sql as $$ select null::uuid $$;
    create function normalize_part_code(text) returns text language sql immutable as $$
      select regexp_replace($1,'[^a-zA-Z0-9]','','g')
    $$;
    create function normalize_product_conflict_value(text,text) returns text language sql as $$ select lower($2) $$;
    create function product_conflict_index_key(text) returns text language sql as $$ select $1 $$;
    create table catalog_products(
      id uuid primary key, organization_id uuid, brand_id uuid, product_code text,
      normalized_code text generated always as (normalize_part_code(product_code)) stored,
      ean text, normalized_ean text generated always as (coalesce(ean,'')) stored,
      dimensions jsonb, description text, description_tr text, origin text, hs_code text,
      weight_kg numeric, oem_no text, vehicle text, vehicle_model text, market_segment text,
      image_url text, lifecycle_status text, lifecycle_note text, updated_at timestamptz
    );
    create table product_attribute_conflicts (
      organization_id uuid,product_id uuid,brand_id uuid,product_code text,field_name text,
      existing_value text,incoming_value text,normalized_incoming_value text,source_type text,
      source_reference text,status text default 'pending_review',detection_count int default 1,last_detected_at timestamptz
    );
    create unique index conflict_pending on product_attribute_conflicts
      (organization_id,product_id,field_name,normalized_incoming_value) where status='pending_review';
    create table catalog_brand_jobs(id uuid,organization_id uuid,mode text,status text,
      lease_token uuid,lease_expires_at timestamptz,next_index integer,manifest jsonb);
    create table catalog_brand_job_items(organization_id uuid,job_id uuid,item_index integer,observation jsonb,product_code text);
    create table catalog_external_sources(id uuid,organization_id uuid,source_key text,is_active boolean,
      license_posture text,credential_boundary text,rate_limit_posture text,metadata jsonb);
    create table catalog_brand_item_applications(job_id uuid,item_index integer,organization_id uuid,catalog_product_id uuid,result jsonb);
    create table brands(id uuid,organization_id uuid,name text);
  `);
  await db.exec(await migration('20261221121606_catalog_merge_missing_measurements'));
  await db.exec(await migration('20261221143512_catalog_enrichment_conflict_evidence'));
  await db.query(`
    insert into catalog_products(id,organization_id,brand_id,product_code,dimensions)
    values($1,$2,$3,$4,'{"diameter_mm":83}')
  `,[product,org,brand,code]);
  await db.exec("set request.jwt.claim.role='service_role'");
  return db;
}

const one = async (db,sql,args=[]) => (await db.query(sql,args)).rows[0];
const row = fields => [{ organization_id:org,brand_id:brand,product_code:code,source_reference:document,...fields }];
const write = async (db,rpc,fields) => (
  await one(db,`select public.${rpc}($1::jsonb,'official') result`,[JSON.stringify(row(fields))])
).result;
const audit = db => db.query('select field_name,outcome,source_reference,previous_value,observed_value,applied_value from catalog_enrichment_internal.evidence order by id');

test('one contradictory diameter holds every supplied dimension and stores the source', async t => {
  const db=await fixture();
  t.after(()=>db.close());
  const observed={diameter_mm:82,thickness_mm:0.8};
  const blocked=await write(db,'apply_catalog_product_dimensions_guarded_bulk',{dimensions:observed});
  assert.equal(blocked.applied_count,0);
  assert.equal(blocked.unchanged_count,1);
  assert.equal(blocked.conflict_count,1);
  assert.deepEqual((await one(db,'select dimensions from catalog_products')).dimensions,{diameter_mm:83});
  const good=await write(db,'apply_catalog_product_dimensions_guarded_bulk',{dimensions:{thickness_mm:0.8}});
  assert.equal(good.applied_count,1);
  assert.equal((await write(db,'apply_catalog_product_dimensions_guarded_bulk',{dimensions:{thickness_mm:0.8}})).unchanged_count,1);
  assert.deepEqual((await audit(db)).rows,[
    {field_name:'dimensions',outcome:'conflict',source_reference:document,previous_value:{diameter_mm:83},observed_value:observed,applied_value:null},
    {field_name:'dimensions',outcome:'applied',source_reference:document,previous_value:{diameter_mm:83},observed_value:{thickness_mm:0.8},applied_value:{diameter_mm:83,thickness_mm:0.8}},
  ]);
  const acl=await one(db,`select has_schema_privilege('anon','catalog_enrichment_internal','usage') anon,
    has_table_privilege('service_role','catalog_enrichment_internal.evidence','update') can_update,
    has_table_privilege('service_role','catalog_enrichment_internal.evidence','select') can_read`);
  assert.deepEqual(acl,{anon:false,can_update:false,can_read:true});
});

test('brand writer checks raw measurements even if the old planner hid the mismatch', async t => {
  const db=await fixture();
  t.after(()=>db.close());
  const lease=id(5),job=id(6),source=id(7);
  await db.query("insert into brands values($1,$2,'Victor Reinz')",[brand,org]);
  await db.query(`insert into catalog_external_sources
    values($1,$2,'test_source',true,'allowed','none','bounded',$3::jsonb)`,[source,org,JSON.stringify({
    brand_engine_read_allowed:true,brand_engine_enrichment_allowed:true,allowed_brands:['Victor Reinz'],
    allowed_evidence_hosts:['example.org'],approval_actor:'fixture',publication_approval_reference:'fixture',
  })]);
  await db.query(`insert into catalog_brand_jobs values($1,$2,'publish','running',$3,now()+interval '1 hour',0,$4::jsonb)`,
    [job,org,lease,JSON.stringify({source_key:'test_source',brand:'Victor Reinz'})]);
  const obs={brand:'Victor Reinz',code,sourceUrl:document,sourceKey:'test_source',fingerprint:'receipt',
    before:{id:product,dimensions:{diameter_mm:83},description:null},
    fields:{dimensions:{diameter_mm:83,thickness_mm:0.8},description:'Oil seal'},
    sourceFields:{dimensions:{diameter_mm:82,thickness_mm:0.8},description:'Oil seal'}};
  await db.query('insert into catalog_brand_job_items values($1,$2,0,$3::jsonb,$4)',[org,job,JSON.stringify(obs),code]);
  const apply=()=>one(db,'select apply_catalog_brand_job_item($1,$2,$3,0) result',[org,job,lease]);
  const {result}=await apply();
  assert.equal(result.fields.dimensions,'measurement_conflict');
  assert.equal(result.fields.description,'applied');
  assert.deepEqual(await one(db,'select dimensions,description from catalog_products'),
    {dimensions:{diameter_mm:83},description:'Oil seal'});
  assert.deepEqual((await apply()).result,result);
  assert.deepEqual((await audit(db)).rows.map(r=>[r.field_name,r.outcome,r.source_reference]),
    [['dimensions','conflict',document],['description','applied',document]]);
});

test('scalar writer holds invalid and cross-brand duplicate GTINs with provenance', async t => {
  const db=await fixture();
  t.after(()=>db.close());
  await db.query(`insert into catalog_products(id,organization_id,brand_id,product_code,ean)
    values($1,$2,$3,'OTHER','04026635187257')`,[otherProduct,org,id(8)]);
  const scalar='apply_catalog_product_enrichment_guarded';
  assert.equal((await write(db,scalar,{ean:'4026635187257'})).conflict_count,1);
  assert.equal((await write(db,scalar,{ean:'4026635187258'})).conflict_count,1);
  assert.equal((await one(db,'select ean from catalog_products where id=$1',[product])).ean,null);
  assert.equal((await write(db,scalar,{ean:'4026635217312'})).applied_count,1);
  assert.equal((await one(db,'select ean from catalog_products where id=$1',[product])).ean,'4026635217312');
  assert.deepEqual((await audit(db)).rows.map(r=>[r.outcome,r.source_reference]),
    [['conflict',document],['invalid',document],['applied',document]]);
});

test('Victor Reinz completion processes verified existing cards independently and preserves current values', async t => {
  const db = await fixture();
  t.after(() => db.close());
  await db.exec(`
    create table catalog_product_source_records (
      id uuid default gen_random_uuid(), organization_id uuid, catalog_product_id uuid,
      source_key text, source_url text, source_product_id text, source_product_type text,
      payload_fingerprint text, unique (organization_id,catalog_product_id,source_key,payload_fingerprint)
    );
    create table catalog_product_relations (
      organization_id uuid, catalog_product_id uuid, relation_type text, related_brand text,
      related_product_code text, source_record_id uuid, relation_fingerprint text
    );
    create function apply_catalog_provider_enrichment_protocol(jsonb,text,text) returns jsonb
    language sql as $$ select jsonb_build_object(
      'scalar', apply_catalog_product_enrichment_guarded($1,$2,$3),
      'dimensions', apply_catalog_product_dimensions_guarded_bulk($1,$2,$3)
    ) $$;
  `);
  await db.exec(await migration('20261222113029_victor_reinz_existing_catalog_completion'));
  await db.query("insert into brands (id, organization_id, name) values ($1, $2, 'Victor Reinz')", [brand, org]);
  await db.query("update catalog_products set description_tr = 'Mevcut ürün adı', oem_no = '12345' where id = $1", [product]);
  const publisher = "https://www.victorreinz.com/EN/Catalog/PDF-Catalog.aspx";
  const input = {
    product_id: product,
    product_code: code,
    fields: { description: 'Oil seal', oem_no: '54321', vehicle: 'Verified vehicle' },
    evidence: { description: publisher, oem_no: publisher, vehicle: [publisher, publisher + '#page=22'] },
  };
  const fill = card => one(db, 'select complete_victor_reinz_existing_catalog($1,$2::jsonb) as result',
    [org, JSON.stringify([card])]);
  const first = (await fill(input)).result;
  assert.equal(first.processed_cards, 1);
  assert.equal(first.skipped_fields, 2);
  assert.deepEqual(await one(db, 'select description,description_tr,oem_no,vehicle from catalog_products where id=$1', [product]),
    { description: null, description_tr: 'Mevcut ürün adı', oem_no: '12345', vehicle: 'Verified vehicle' });
  assert.equal((await fill(input)).result.skipped_fields, 3);
  const events = (await audit(db)).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0].field_name, 'vehicle');
  assert.equal(events[0].source_reference, publisher + ' | ' + publisher + '#page=22');
  await assert.rejects(fill({...input, product_id: otherProduct}), /does not exist/);
  await assert.rejects(fill({...input, evidence: {...input.evidence, vehicle: 'https://spareto.com/product'}}), /Invalid Victor Reinz/);
  assert.deepEqual(await one(db, "select has_function_privilege('anon','complete_victor_reinz_existing_catalog(uuid,jsonb)','execute') as allowed"),
    { allowed: false });
  const linkedCode = '81-11111-10';
  const replacement = {...input, fields: { replacement_code: linkedCode }, evidence: {replacement_code: publisher}};
  assert.equal((await fill(replacement)).result.replacement_links, 0);
  await db.query('insert into catalog_products(id,organization_id,brand_id,product_code) values($1,$2,$3,$4)',
    [otherProduct, org, brand, linkedCode]);
  assert.equal((await fill(replacement)).result.replacement_links, 1);
  assert.equal((await fill(replacement)).result.replacement_links, 0);
  assert.deepEqual(await one(db, 'select relation_type,related_product_code from catalog_product_relations'),
    { relation_type: 'replaced_by', related_product_code: linkedCode });
});
