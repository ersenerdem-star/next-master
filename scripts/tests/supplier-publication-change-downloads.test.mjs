import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import ExcelJS from 'exceljs';
import {createXlsxExportStream} from '../../netlify/functions/_shared/admin-export-stream.mts';

test('publication changes use the actual previous release and keep code text', async () => {
  const db = new PGlite();
  const org = '00000000-0000-0000-0000-000000000001';
  const baseline = '00000000-0000-0000-0000-000000000002';
  const release = '00000000-0000-0000-0000-000000000003';
  const changesPage = (kind, cursor, previous = baseline) => db.query(
    'select public.get_supplier_publication_change_page($1,$2,$3,$4,$5) as page',
    [org, release, previous, kind, cursor],
  ).then(result => result.rows[0].page);
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema supplier_price_ingestion_internal;
      create table app_export_jobs(export_type text check (export_type in ('supplier_price_list')));
      create table suppliers(id uuid,organization_id uuid,name text);
      create table brands(id uuid,organization_id uuid,name text);
      create table supplier_price_releases(id uuid,organization_id uuid,supplier_id uuid,brand_id uuid,source_date date,total_rows bigint);
      create table supplier_price_publications(id uuid,organization_id uuid,supplier_id uuid,brand_id uuid,
        release_id uuid,published_at timestamptz,superseded_at timestamptz,publication_version bigint);
      create table supplier_price_ingestion_internal.production_publication_decisions(publication_id uuid,expected_previous_publication_id uuid);
      create table supplier_price_release_rows(release_id uuid,source_row_number bigint,product_code text,normalized_code text,
        buy_price numeric,currency text,row_status text);
      insert into suppliers values ('${org}','${org}','Romany');
      insert into brands values ('${org}','${org}','BMW');
      insert into supplier_price_releases values
        ('${baseline}','${org}','${org}','${org}','2026-12-14',3),
        ('${release}','${org}','${org}','${org}','2026-12-21',10002);
      insert into supplier_price_publications values
        ('${baseline}','${org}','${org}','${org}','${baseline}','2026-12-14','2026-12-20',1),
        ('${release}','${org}','${org}','${org}','${baseline}','2026-12-20','2026-12-21',2),
        ('00000000-0000-0000-0000-000000000004','${org}','${org}','${org}','${release}','2026-12-21',null,3);
      insert into supplier_price_ingestion_internal.production_publication_decisions values
        ('00000000-0000-0000-0000-000000000004','${baseline}');
      insert into supplier_price_release_rows values
        ('${baseline}',1,'0012','0012',10,'EUR','accepted'),
        ('${baseline}',2,'0007','0007',5,'EUR','accepted'),
        ('${baseline}',3,'0008','0008',5,'EUR','accepted'),
        ('${release}',5001,'0007','0007',5,'EUR','accepted'),
        ('${release}',5002,'0008','0008',5,'USD','accepted'),
        ('${release}',5003,'0099','0099',5,'EUR','rejected'),
        ('${release}',10001,'0012','0012',12.7,'EUR','accepted'),
        ('${release}',10002,'00001234567890123456','00001234567890123456',3.3,'EUR','accepted');
    `);
    await db.exec(await readFile(new URL('../../supabase/migrations/20261224114500_supplier_publication_change_downloads.sql', import.meta.url), 'utf8'));
    await db.exec(await readFile(new URL('../../supabase/migrations/20261224115900_supplier_publication_change_page_permissions.sql', import.meta.url), 'utf8'));
    await db.exec('set role service_role');
    await assert.rejects(db.query('select * from supplier_price_release_rows'), /permission denied/);
    assert.deepEqual(await changesPage('changed', 0), {cursor: 5000, rows: []});
    assert.deepEqual((await changesPage('changed', 5000)).rows, [{code:'0008', oldPrice:5, oldCurrency:'EUR', price:5, currency:'USD'}]);
    assert.deepEqual((await changesPage('changed', 10000)).rows, [{code:'0012', oldPrice:10, oldCurrency:'EUR', price:12.7, currency:'EUR'}]);
    const page = await changesPage('added', 10000);
    assert.equal(page.cursor, 10002);
    assert.equal(page.rows[0].code, '00001234567890123456');
    assert.equal(page.rows[0].oldPrice, null);
    await assert.rejects(changesPage('changed', 0, null), /SCOPE_INVALID/);
    const wrongTenant = await db.query('select public.get_supplier_publication_change_scope($1,$2) as scope', [release, release]);
    assert.equal(wrongTenant.rows[0].scope, null);
    await db.exec('set role authenticated');
    await assert.rejects(changesPage('added', 0), /permission denied/);
    await db.exec('reset role');
    const writer = await createXlsxExportStream(['Code', 'New Price'], 'New products');
    try {
      await writer.append(page.rows.map(row => [row.code, row.price]));
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await writer.finish());
      const sheet = workbook.getWorksheet('New products');
      assert.equal(sheet.getCell('A2').value, '00001234567890123456');
      assert.equal(sheet.getCell('B2').value, 3.3);
    } finally {
      await writer.cleanup();
    }
  } finally {
    await db.close();
  }
});
