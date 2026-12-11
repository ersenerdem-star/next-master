-- Seed verified Leyo brand and group labels in the staging review organization.
insert into public.brands(id,organization_id,name) values
  ('585e4d3e-3ec1-5671-a01a-97056e933fa0','b0000000-0000-4000-8000-000000000001','Aston Martin'),
  ('1e38ce2b-e6d4-5e49-90d1-69aa3c95e0e3','b0000000-0000-4000-8000-000000000001','Bentley'),
  ('877ef1ad-20c2-504a-aa57-d7e7e1427405','b0000000-0000-4000-8000-000000000001','BYD'),
  ('65b4a8ea-63bd-52bc-bf71-af30194c6b15','b0000000-0000-4000-8000-000000000001','Daihatsu'),
  ('202b8d14-8ab7-50bf-9884-b0a030f20105','b0000000-0000-4000-8000-000000000001','FCA'),
  ('61cae84d-eb87-5b34-bf89-584f7c38c1ed','b0000000-0000-4000-8000-000000000001','Ferrari'),
  ('165a5182-2f43-51a6-96d2-0378122faf98','b0000000-0000-4000-8000-000000000001','Honda'),
  ('4d263307-befc-575d-8934-00ab012befdf','b0000000-0000-4000-8000-000000000001','Hyundai&Kia'),
  ('0adf7c05-40a6-5e7e-a435-b21d8d84ab5f','b0000000-0000-4000-8000-000000000001','Jaguar'),
  ('5d035a1b-15dc-5cfa-8508-8a1bef0459ef','b0000000-0000-4000-8000-000000000001','Lamborghini'),
  ('f5876f86-b650-5e1e-8f5a-ad3dce9e495c','b0000000-0000-4000-8000-000000000001','Land Rover'),
  ('56ac6489-0abe-5b2a-92cb-3ef9340f4c78','b0000000-0000-4000-8000-000000000001','Ligier'),
  ('6ef32590-2b3b-5815-9848-4c0409151d99','b0000000-0000-4000-8000-000000000001','Lynk & Co'),
  ('83cbe729-f341-5407-b4f2-54ceeb2ed26f','b0000000-0000-4000-8000-000000000001','Maserati'),
  ('0eb219bb-ff59-5cc1-b37c-019934927658','b0000000-0000-4000-8000-000000000001','Maxus'),
  ('e176c20d-118b-5900-a1c0-60eeedfcc6e6','b0000000-0000-4000-8000-000000000001','Mazda'),
  ('4a19afa5-6f01-54bc-8c27-b46c2156ce9f','b0000000-0000-4000-8000-000000000001','MG'),
  ('b23ebb9b-5541-56ca-b2d5-83e1592b8c0d','b0000000-0000-4000-8000-000000000001','Mitsubishi'),
  ('ae8870f9-b569-50d7-8a6a-051fa46368f5','b0000000-0000-4000-8000-000000000001','Nissan'),
  ('3a6a4235-0681-5945-8b97-b502b1077a12','b0000000-0000-4000-8000-000000000001','Opel'),
  ('7999ebac-4c5a-5bee-9819-446a44e8dd45','b0000000-0000-4000-8000-000000000001','Ora'),
  ('7f517891-9293-5c75-aae2-b5285eb51989','b0000000-0000-4000-8000-000000000001','PSA'),
  ('ebada714-c54a-5f54-aafd-debff48cbc8c','b0000000-0000-4000-8000-000000000001','Renault Truck'),
  ('dcd85072-2e13-57bc-8f7e-1832bda94584','b0000000-0000-4000-8000-000000000001','Renault'),
  ('68cf91a8-8d6a-575d-92d1-8811e9944d60','b0000000-0000-4000-8000-000000000001','Seres'),
  ('77f53451-9584-53d3-a081-cfe0c7e7477e','b0000000-0000-4000-8000-000000000001','SsangYong'),
  ('3ac4b559-e749-5a03-85f5-b991874538cb','b0000000-0000-4000-8000-000000000001','Subaru'),
  ('dd6090ba-a733-5c35-8c0f-7efaa065e3e2','b0000000-0000-4000-8000-000000000001','Suzuki'),
  ('b233cbd8-d05e-5365-9e10-f3a1a7a84c7b','b0000000-0000-4000-8000-000000000001','Toyota'),
  ('1f0a0374-bf6c-5065-9d44-c9a1e723bb10','b0000000-0000-4000-8000-000000000001','Volvo'),
  ('7aa18dce-1d65-5609-ac72-47fcba78530c','b0000000-0000-4000-8000-000000000001','Xpeng');

-- Resolve idempotency receipts only for the configured Leyo review scopes.
create or replace function public.find_leyo_staging_receipt(input_source text, input_idempotency_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object('releaseId',r.id)
  from public.supplier_price_upload_sessions u
  join public.supplier_price_releases r on r.id=u.release_id and r.organization_id=u.organization_id
  join public.supplier_release_review_impacts i on i.release_id=r.id
  where u.idempotency_key=input_idempotency_key
    and input_idempotency_key ~ ('^leyo-source:' || input_source || ':[0-9a-f]{64}:[0-9a-f]{64}$')
    and r.organization_id='b0000000-0000-4000-8000-000000000001'::uuid
    and r.supplier_id='139c4256-92f1-4493-bc13-3dcdbca31b97'::uuid
    and r.brand_id=case input_source
      when 'daf' then '0f635d98-a96e-4145-a8c8-3dcd3b9a3665'::uuid
      when 'iveco' then '4fc24bfd-17f8-4eea-b945-a79e9e97f55b'::uuid
      when 'man-truck' then '6590f62e-6d38-43b3-8769-b2a0dcbde3c7'::uuid
      when 'scania' then 'ef62f70a-d5e5-4cab-891e-d98e7da4a16d'::uuid
      when 'volvo-truck' then '8c29da00-4a94-49d5-9c82-42eb08a7c099'::uuid
      when 'bmw' then 'f4545541-f718-4c97-b894-25ee59633cfa'::uuid
      when 'ford' then 'b805aef2-0b00-45ab-b89b-419a0b1cb8ca'::uuid
      when 'isuzu' then '6e661df7-6038-4f96-b96a-187df55e4761'::uuid
      when 'mercedes-benz' then 'b0261209-0000-4000-8000-000000000005'::uuid
      when 'aston-martin' then '585e4d3e-3ec1-5671-a01a-97056e933fa0'::uuid
      when 'bentley' then '1e38ce2b-e6d4-5e49-90d1-69aa3c95e0e3'::uuid
      when 'byd' then '877ef1ad-20c2-504a-aa57-d7e7e1427405'::uuid
      when 'daihatsu' then '65b4a8ea-63bd-52bc-bf71-af30194c6b15'::uuid
      when 'fca' then '202b8d14-8ab7-50bf-9884-b0a030f20105'::uuid
      when 'ferrari' then '61cae84d-eb87-5b34-bf89-584f7c38c1ed'::uuid
      when 'honda' then '165a5182-2f43-51a6-96d2-0378122faf98'::uuid
      when 'hyundai-kia' then '4d263307-befc-575d-8934-00ab012befdf'::uuid
      when 'jaguar' then '0adf7c05-40a6-5e7e-a435-b21d8d84ab5f'::uuid
      when 'lamborghini' then '5d035a1b-15dc-5cfa-8508-8a1bef0459ef'::uuid
      when 'land-rover' then 'f5876f86-b650-5e1e-8f5a-ad3dce9e495c'::uuid
      when 'ligier' then '56ac6489-0abe-5b2a-92cb-3ef9340f4c78'::uuid
      when 'lynk-co' then '6ef32590-2b3b-5815-9848-4c0409151d99'::uuid
      when 'maserati' then '83cbe729-f341-5407-b4f2-54ceeb2ed26f'::uuid
      when 'maxus' then '0eb219bb-ff59-5cc1-b37c-019934927658'::uuid
      when 'mazda' then 'e176c20d-118b-5900-a1c0-60eeedfcc6e6'::uuid
      when 'mg' then '4a19afa5-6f01-54bc-8c27-b46c2156ce9f'::uuid
      when 'mitsubishi' then 'b23ebb9b-5541-56ca-b2d5-83e1592b8c0d'::uuid
      when 'nissan' then 'ae8870f9-b569-50d7-8a6a-051fa46368f5'::uuid
      when 'opel' then '3a6a4235-0681-5945-8b97-b502b1077a12'::uuid
      when 'ora' then '7999ebac-4c5a-5bee-9819-446a44e8dd45'::uuid
      when 'psa' then '7f517891-9293-5c75-aae2-b5285eb51989'::uuid
      when 'renault-truck' then 'ebada714-c54a-5f54-aafd-debff48cbc8c'::uuid
      when 'renault' then 'dcd85072-2e13-57bc-8f7e-1832bda94584'::uuid
      when 'seres' then '68cf91a8-8d6a-575d-92d1-8811e9944d60'::uuid
      when 'ssangyong' then '77f53451-9584-53d3-a081-cfe0c7e7477e'::uuid
      when 'subaru' then '3ac4b559-e749-5a03-85f5-b991874538cb'::uuid
      when 'suzuki' then 'dd6090ba-a733-5c35-8c0f-7efaa065e3e2'::uuid
      when 'toyota' then 'b233cbd8-d05e-5365-9e10-f3a1a7a84c7b'::uuid
      when 'vag' then 'b0261209-0000-4000-8000-000000000004'::uuid
      when 'volvo' then '1f0a0374-bf6c-5065-9d44-c9a1e723bb10'::uuid
      when 'xpeng' then '7aa18dce-1d65-5609-ac72-47fcba78530c'::uuid
    end
    and u.status='uploaded' and r.mode='merge'
    and r.status in ('uploaded','parsing','validated','published','superseded');
$$;

revoke all on function public.find_leyo_staging_receipt(text,text) from public, anon, authenticated, service_role;
grant execute on function public.find_leyo_staging_receipt(text,text) to service_role;
