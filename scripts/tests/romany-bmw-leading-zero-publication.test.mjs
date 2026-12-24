import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('publication rejects the three truncated codes only for Romany BMW', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema supplier_price_ingestion_internal;
      create table suppliers(id integer, organization_id integer, name text);
      create table brands(id integer, organization_id integer, name text);
      create table supplier_price_release_rows(release_id integer, normalized_code text, row_status text, buy_price numeric, moq integer);
      create table supplier_current_price_pointers(organization_id integer, supplier_id integer, brand_id integer,
        release_id integer, publication_id integer, primary key(organization_id, supplier_id, brand_id));
      insert into suppliers values (1,1,'Romany'),(2,1,'Leyo');
      insert into brands values (1,1,'BMW'),(2,1,'MINI');
      insert into supplier_price_release_rows values
        (1,'01402720257','accepted',38.22,1),
        (1,'07148905084','accepted',3.31,10),
        (1,'07149626259','accepted',3.30,5),
        (2,'1402720257','accepted',38.22,1),
        (3,'7148905084','accepted',3.31,10),
        (4,'7149626259','accepted',3.30,5),
        (5,'9876543210','accepted',4.00,1);
    `);
    const migration = new URL('../../supabase/migrations/20261224134000_guard_romany_bmw_leading_zero_codes.sql', import.meta.url);
    await db.exec(await readFile(migration, 'utf8'));
    await db.exec('insert into supplier_current_price_pointers values (1,1,1,1,1)');
    for (const release of [2, 3, 4]) {
      await assert.rejects(db.query('update supplier_current_price_pointers set release_id=$1 where supplier_id=1 and brand_id=1', [release]),
        /ROMANY_BMW_LEADING_ZERO_REQUIRED/);
    }
    const retained = await db.query('select r.normalized_code,r.buy_price,r.moq from supplier_current_price_pointers p join supplier_price_release_rows r using (release_id) order by 1');
    assert.deepEqual(retained.rows, [
      {normalized_code:'01402720257', buy_price:'38.22', moq:1},
      {normalized_code:'07148905084', buy_price:'3.31', moq:10},
      {normalized_code:'07149626259', buy_price:'3.30', moq:5},
    ]);
    await db.exec('insert into supplier_current_price_pointers values (1,1,2,2,2),(1,2,1,3,3)');
    await db.exec('update supplier_current_price_pointers set release_id=5 where supplier_id=1 and brand_id=1');
  } finally {
    await db.close();
  }
});
