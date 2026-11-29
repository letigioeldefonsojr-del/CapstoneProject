-- Almares 328 - DEMO for the panel: stock is kept separately and accurately for each branch.
-- Paste into Supabase > SQL Editor > Run. It creates a throw-away product "ZZ DEMO", runs the steps below
-- with the real stock functions, shows one result table, then removes the demo product again.
-- (The audit_log lines it writes stay, on purpose: they show who/what/when.)
-- Needs step 14 to be installed first.

create temp table if not exists demo_result (step int, what text, balete int, banaba int, balagtas int, total int, outcome text);
truncate demo_result;

do $$
declare
  n int := 0;
  actor jsonb := '{"uid":"demo","email":"demo@almares328","name":"Demo (SQL editor)","role":"admin"}';
  err text;
begin
  delete from public.products where id = 'ZZ-DEMO';
  insert into public.products (id, name, category, price, stock_count, available) values ('ZZ-DEMO', 'ZZ DEMO Milk 1L', 'Demo', 50, 0, false);

  -- local helper: record the three branches + total after each step
  create or replace function pg_temp.snap(s int, w text, o text) returns void language sql as $f$
    insert into demo_result
    select s, w,
      coalesce((select qty from public.branch_stock where product_id='ZZ-DEMO' and variant='' and branch_id='balete'),0),
      coalesce((select qty from public.branch_stock where product_id='ZZ-DEMO' and variant='' and branch_id='banaba'),0),
      coalesce((select qty from public.branch_stock where product_id='ZZ-DEMO' and variant='' and branch_id='balagtas'),0),
      (select stock_count from public.products where id='ZZ-DEMO'), o
  $f$;

  perform public.set_branch_stock('ZZ-DEMO', '', 'balete',   100, actor, 'demo opening count');
  perform public.set_branch_stock('ZZ-DEMO', '', 'banaba',    40, actor, 'demo opening count');
  perform public.set_branch_stock('ZZ-DEMO', '', 'balagtas',  25, actor, 'demo opening count');
  perform pg_temp.snap(1, 'Opening counts: Balete 100, Banaba East 40, Balagtas 25', 'ok');

  perform public.apply_sale('[{"id":"ZZ-DEMO","qty":30}]', 'demo-sale-1', 'banaba');
  perform pg_temp.snap(2, 'Sell 30 at Banaba East -> only Banaba East goes down', 'ok');

  begin
    perform public.apply_sale('[{"id":"ZZ-DEMO","qty":30}]', 'demo-sale-2', 'balagtas');
    perform pg_temp.snap(3, 'Try to sell 30 at Balagtas (it has only 25)', 'WRONG: allowed');
  exception when others then
    get stacked diagnostics err = message_text;
    perform pg_temp.snap(3, 'Try to sell 30 at Balagtas (it has only 25)', 'REFUSED: ' || err || ' (nothing changed)');
  end;

  perform public.apply_sale('[{"id":"ZZ-DEMO","qty":30}]', 'demo-sale-1', 'banaba');
  perform pg_temp.snap(4, 'Same sale sent twice (a retry) -> not deducted twice', 'ok');

  perform public.transfer_stock('ZZ-DEMO', '', 'balete', 'balagtas', 20, actor, 'demo transfer');
  perform pg_temp.snap(5, 'Transfer 20 Balete -> Balagtas (total unchanged)', 'ok');

  perform public.restock('[{"id":"ZZ-DEMO","qty":5,"branch":"banaba"}]');
  perform pg_temp.snap(6, 'Cancelled order gives 5 back to Banaba East (the branch it came from)', 'ok');

  insert into demo_result
  select 7, 'Check: the total always equals the sum of the three branches',
         null, null, null, null,
         case when exists (select 1 from public.stock_reconciliation() where product_id = 'ZZ-DEMO') then 'MISMATCH' else 'OK - matches' end;

  delete from public.products where id = 'ZZ-DEMO';   -- removes the demo branch rows too (cascade)
end $$;

select step, what, balete, banaba as banaba_east, balagtas, total, outcome from demo_result order by step;
