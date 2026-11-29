-- Almares 328 - Supabase step 14: stock kept separately for each of the 3 branches + one audit log.
-- Paste this whole file into Supabase > SQL Editor > New query > Run (once). Safe to run again.
--
-- What this does
--   1. branches        the three stores (Balete, Banaba East, Balagtas).
--   2. branch_stock    the REAL stock: one row per product (and variant) per branch.
--                      products.stock_count / flavors[].stock stay as the all-branch TOTAL, kept equal to the
--                      sum of the branch rows by a trigger, so the customer app and old screens keep working.
--   3. Every stock function now works on ONE branch and cannot go below zero (CHECK qty >= 0).
--   4. audit_log       append-only record of who changed what (stock, prices, refunds, transfers ...).
--   5. Opening balance: today's stock is copied into the MAIN branch (Balete). Use the Inventory page
--      (pick a branch, set its counts) or "Transfer stock" to spread it to Banaba East and Balagtas.

-- ---------------------------------------------------------------------------------------------
-- 1. Branches
-- ---------------------------------------------------------------------------------------------
create table if not exists public.branches (
  id               text primary key,
  name             text not null,            -- exactly the text the apps save as pickupBranch / deliveryBranch
  short_name       text not null,
  accepts_delivery boolean not null default false,
  is_main          boolean not null default false,
  sort_order       integer not null default 0,
  active           boolean not null default true
);
create unique index if not exists branches_one_main on public.branches (is_main) where is_main;

insert into public.branches (id, name, short_name, accepts_delivery, is_main, sort_order) values
  ('balete',   'Balete Relocation Site, Batangas City', 'Balete',      true,  true,  1),
  ('banaba',   'Banaba East, Batangas City',            'Banaba East', false, false, 2),
  ('balagtas', 'Balagtas, Batangas City',               'Balagtas',    false, false, 3)
on conflict (id) do update
  set name = excluded.name, short_name = excluded.short_name,
      accepts_delivery = excluded.accepts_delivery, sort_order = excluded.sort_order;

alter table public.branches enable row level security;
drop policy if exists "branches are readable" on public.branches;
create policy "branches are readable" on public.branches for select to anon, authenticated using (true);
revoke insert, update, delete on public.branches from anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. Stock per branch
-- ---------------------------------------------------------------------------------------------
create table if not exists public.branch_stock (
  product_id text    not null references public.products(id) on delete cascade,
  variant    text    not null default '',     -- '' = the product itself, otherwise the variant (flavor) name
  branch_id  text    not null references public.branches(id),
  qty        integer not null default 0 check (qty >= 0),
  updated_at timestamptz not null default now(),
  primary key (product_id, variant, branch_id)
);
create index if not exists branch_stock_branch_idx on public.branch_stock (branch_id, qty);

alter table public.branch_stock enable row level security;
revoke all on public.branch_stock from anon, authenticated;     -- only the store-api function (service role)

-- Keeps products.stock_count / flavors[].stock equal to the sum of the branches.
create or replace function public.sync_stock_totals()
returns trigger
language plpgsql
set search_path = public
as $$
declare pid text; v text; tot int; fl jsonb; idx int; i int;
begin
  if tg_op = 'DELETE' then pid := old.product_id; v := old.variant; else pid := new.product_id; v := new.variant; end if;
  select coalesce(sum(qty), 0) into tot from public.branch_stock where product_id = pid and variant = v;
  if v = '' then
    update public.products set stock_count = tot, available = tot > 0, updated_at = now()
     where id = pid and stock_count is not null;
  else
    select flavors into fl from public.products where id = pid;
    if fl is null then return null; end if;
    idx := null;
    for i in 0 .. jsonb_array_length(fl) - 1 loop
      if coalesce(fl->i->>'name', fl->i->>'flavor', fl->i->>'label') = v then idx := i; exit; end if;
    end loop;
    if idx is not null and nullif(fl->idx->>'stock', '') is not null then
      fl := jsonb_set(fl, array[idx::text, 'stock'], to_jsonb(tot));
      fl := jsonb_set(fl, array[idx::text, 'available'], to_jsonb(tot > 0));
      update public.products set flavors = fl, updated_at = now() where id = pid;
    end if;
  end if;
  return null;
end $$;

drop trigger if exists branch_stock_sync on public.branch_stock;
create trigger branch_stock_sync after insert or update or delete on public.branch_stock
  for each row execute function public.sync_stock_totals();

-- Opening balance (runs only while branch_stock is still empty, so re-running never double counts).
do $$
declare main_id text;
begin
  select id into main_id from public.branches where is_main limit 1;
  if not exists (select 1 from public.branch_stock) then
    alter table public.branch_stock disable trigger branch_stock_sync;
    insert into public.branch_stock (product_id, variant, branch_id, qty)
      select id, '', main_id, greatest(stock_count, 0) from public.products where stock_count is not null;
    insert into public.branch_stock (product_id, variant, branch_id, qty)
      select p.id, coalesce(f->>'name', f->>'flavor', f->>'label'), main_id, greatest((f->>'stock')::int, 0)
        from public.products p, jsonb_array_elements(p.flavors) f
       where nullif(f->>'stock', '') is not null
         and coalesce(f->>'name', f->>'flavor', f->>'label') is not null
      on conflict do nothing;
    alter table public.branch_stock enable trigger branch_stock_sync;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Audit log (append only)
-- ---------------------------------------------------------------------------------------------
create table if not exists public.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_uid   text,
  actor_email text,
  actor_name  text,
  actor_role  text,
  branch_id   text,
  action      text not null,          -- stock.set, stock.transfer, stock.sale, product.update, refund.create ...
  entity      text not null,          -- stock | product | sale | refund | account ...
  entity_id   text,
  summary     text not null,
  detail      jsonb not null default '{}'::jsonb,
  ref         text
);
create index if not exists audit_log_at_idx     on public.audit_log (at desc);
create index if not exists audit_log_entity_idx on public.audit_log (entity, at desc);
create index if not exists audit_log_actor_idx  on public.audit_log (actor_uid, at desc);
create index if not exists audit_log_ref_idx    on public.audit_log (ref);

alter table public.audit_log enable row level security;
revoke all on public.audit_log from anon, authenticated;

create or replace function public.audit_log_is_append_only()
returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only: rows cannot be changed or deleted';
end $$;
drop trigger if exists audit_log_no_change   on public.audit_log;
drop trigger if exists audit_log_no_truncate on public.audit_log;
create trigger audit_log_no_change   before update or delete on public.audit_log
  for each row       execute function public.audit_log_is_append_only();
create trigger audit_log_no_truncate before truncate on public.audit_log
  for each statement execute function public.audit_log_is_append_only();

-- Who may do what: the staff table remembers each person's branch and name (filled from Firebase).
alter table public.staff add column if not exists branch_id text;
alter table public.staff add column if not exists name      text;
alter table public.staff add column if not exists email     text;
alter table public.staff add column if not exists checked_at timestamptz;

-- The stock log and sales now say which branch they belong to.
alter table public.stock_movements add column if not exists branch_id text;
alter table public.pos_sales       add column if not exists branch_id text;
create index if not exists pos_sales_branch_idx on public.pos_sales (branch_id, created_at desc);

-- ---------------------------------------------------------------------------------------------
-- 4. Helpers
-- ---------------------------------------------------------------------------------------------
create or replace function public.resolve_branch(b text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare r text;
begin
  if b is null or b = '' then
    select id into r from public.branches where is_main limit 1;
    return r;
  end if;
  select id into r from public.branches where id = b and active;
  if r is null then raise exception 'unknown_branch:%', b; end if;
  return r;
end $$;

-- One product as ONE branch sees it: its stock and its variants' stock are that branch's numbers.
create or replace function public.branch_view(pid text, b text)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'id', p.id,
    'stock_count', case when p.stock_count is null then null
                        else coalesce((select qty from public.branch_stock s
                                        where s.product_id = p.id and s.variant = '' and s.branch_id = b), 0) end,
    'flavors', coalesce((
        select jsonb_agg(
                 case when nullif(f.value->>'stock', '') is not null then
                   f.value || jsonb_build_object('stock', coalesce(s.qty, 0), 'available', coalesce(s.qty, 0) > 0)
                 else f.value end
                 order by f.ord)
          from jsonb_array_elements(p.flavors) with ordinality as f(value, ord)
          left join public.branch_stock s
            on s.product_id = p.id and s.branch_id = b
           and s.variant = coalesce(f.value->>'name', f.value->>'flavor', f.value->>'label')
      ), '[]'::jsonb)
  )
  from public.products p where p.id = pid;
$$;

-- The branch numbers for a list of products (used to show the stock of one branch).
create or replace function public.branch_stock_for(b text, ids text[])
returns table (product_id text, variant text, qty integer)
language sql
stable
security definer
set search_path = public
as $$
  select s.product_id, s.variant, s.qty
    from public.branch_stock s
   where s.branch_id = public.resolve_branch(b) and s.product_id = any(ids);
$$;

-- Low / empty products of ONE branch (variant products are always included), lowest first.
create or replace function public.stock_alert_rows(b text, lim integer default 400)
returns setof public.products
language sql
stable
security definer
set search_path = public
as $$
  select p.*
    from public.products p
    left join public.branch_stock s
      on s.product_id = p.id and s.variant = '' and s.branch_id = public.resolve_branch(b)
   where (p.stock_count is not null and coalesce(s.qty, 0) <= 99)
      or p.stock_count is null
      or p.available = false
   order by (p.stock_count is null), coalesce(s.qty, 0)
   limit greatest(lim, 1);
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. Stock functions (all work on ONE branch; all or nothing)
-- ---------------------------------------------------------------------------------------------
drop function if exists public.apply_sale(jsonb);
drop function if exists public.apply_sale(jsonb, text);
drop function if exists public.restock(jsonb);
drop function if exists public.scan_stock(text, text, text, int);

-- Take stock for a sale at one branch. items: [{"id","variant"|null,"qty"}]. A repeated sale_ref changes nothing.
create or replace function public.apply_sale(items jsonb, sale_ref text default null, p_branch text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  it jsonb; pid text; vname text; q int; b text;
  prod public.products%rowtype;
  idx int; cur int; i int;
  result jsonb := '[]'::jsonb;
  stored jsonb;
begin
  b := public.resolve_branch(p_branch);
  if sale_ref is not null then
    perform pg_advisory_xact_lock(hashtext(sale_ref));
    select r into stored from public.applied_sales where ref = sale_ref;
    if found then return stored; end if;
  end if;

  -- Sorted so two sales touching the same products always lock them in the same order (no deadlocks).
  for it in select e.value from jsonb_array_elements(items) as e(value)
             order by e.value->>'id', coalesce(e.value->>'variant', '') loop
    pid := it->>'id'; vname := nullif(it->>'variant', ''); q := (it->>'qty')::int;
    if q is null or q < 1 then raise exception 'bad_quantity'; end if;
    select * into prod from public.products where id = pid for update;
    if not found then raise exception 'product_missing:%', pid; end if;

    if vname is null then
      if prod.stock_count is not null then
        select qty into cur from public.branch_stock
         where product_id = pid and variant = '' and branch_id = b for update;
        if coalesce(cur, 0) < q then raise exception 'insufficient_stock:%', pid; end if;
        update public.branch_stock set qty = qty - q, updated_at = now()
         where product_id = pid and variant = '' and branch_id = b;
      end if;
    else
      idx := null;
      for i in 0 .. jsonb_array_length(prod.flavors) - 1 loop
        if coalesce(prod.flavors->i->>'name', prod.flavors->i->>'flavor', prod.flavors->i->>'label') = vname then
          idx := i; exit;
        end if;
      end loop;
      if idx is null then raise exception 'variant_missing:%:%', pid, vname; end if;
      if nullif(prod.flavors->idx->>'stock', '') is not null then
        select qty into cur from public.branch_stock
         where product_id = pid and variant = vname and branch_id = b for update;
        if coalesce(cur, 0) < q then raise exception 'insufficient_stock:%:%', pid, vname; end if;
        update public.branch_stock set qty = qty - q, updated_at = now()
         where product_id = pid and variant = vname and branch_id = b;
      end if;
    end if;
    result := result || jsonb_build_array(public.branch_view(pid, b));
  end loop;

  if sale_ref is not null then
    insert into public.applied_sales (ref, r) values (sale_ref, result);
  end if;
  return result;
end $$;

-- Put stock back (refund, cancelled order). Each item may carry its own "branch" (so an online order or a
-- sale goes back to the branch it came from); otherwise p_branch, otherwise the main branch.
create or replace function public.restock(items jsonb, p_branch text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  it jsonb; pid text; vname text; q int; b text;
  prod public.products%rowtype;
  idx int; i int;
  result jsonb := '[]'::jsonb;
begin
  for it in select e.value from jsonb_array_elements(items) as e(value)
             order by e.value->>'id', coalesce(e.value->>'variant', '') loop
    pid := it->>'id'; vname := nullif(it->>'variant', ''); q := (it->>'qty')::int;
    b := public.resolve_branch(coalesce(nullif(it->>'branch', ''), p_branch));
    if q is null or q < 1 then raise exception 'bad_quantity'; end if;
    select * into prod from public.products where id = pid for update;
    if not found then continue; end if;
    if vname is null then
      if prod.stock_count is not null then
        insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, '', b, q)
          on conflict (product_id, variant, branch_id) do update
            set qty = public.branch_stock.qty + excluded.qty, updated_at = now();
      end if;
    else
      idx := null;
      for i in 0 .. jsonb_array_length(prod.flavors) - 1 loop
        if coalesce(prod.flavors->i->>'name', prod.flavors->i->>'flavor', prod.flavors->i->>'label') = vname then
          idx := i; exit;
        end if;
      end loop;
      if idx is not null and nullif(prod.flavors->idx->>'stock', '') is not null then
        insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, vname, b, q)
          on conflict (product_id, variant, branch_id) do update
            set qty = public.branch_stock.qty + excluded.qty, updated_at = now();
      end if;
    end if;
    result := result || jsonb_build_array(public.branch_view(pid, b));
  end loop;
  return result;
end $$;

-- Set ONE branch's count for a product/variant ('' = the product itself). Returns before/after.
create or replace function public.set_branch_stock(pid text, vname text, p_branch text, val integer, actor jsonb default null, reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare b text; prev int; v text := coalesce(vname, ''); pname text;
begin
  b := public.resolve_branch(p_branch);
  if val is null or val < 0 then raise exception 'bad_quantity'; end if;
  select name into pname from public.products where id = pid for update;
  if not found then raise exception 'product_missing:%', pid; end if;
  select qty into prev from public.branch_stock where product_id = pid and variant = v and branch_id = b for update;
  insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, v, b, val)
    on conflict (product_id, variant, branch_id) do update set qty = excluded.qty, updated_at = now();
  if coalesce(prev, -1) <> val then
    insert into public.audit_log (actor_uid, actor_email, actor_name, actor_role, branch_id, action, entity, entity_id, summary, detail)
    values (actor->>'uid', actor->>'email', actor->>'name', actor->>'role', b, 'stock.set', 'stock', pid,
            format('%s%s: %s -> %s at %s', coalesce(nullif(pname, ''), pid), case when v = '' then '' else ' (' || v || ')' end,
                   coalesce(prev, 0), val, b),
            jsonb_build_object('product', pname, 'variant', nullif(v, ''), 'before', coalesce(prev, 0), 'after', val, 'reason', reason));
  end if;
  return jsonb_build_object('previousStock', coalesce(prev, 0), 'newStock', val, 'branch', b);
end $$;

-- Move stock from one branch to another, atomically (never negative, nothing lost or created).
create or replace function public.transfer_stock(pid text, vname text, from_branch text, to_branch text, q integer, actor jsonb default null, note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare a text; b text; v text := coalesce(vname, ''); cur_a int; cur_b int; pname text;
begin
  a := public.resolve_branch(from_branch); b := public.resolve_branch(to_branch);
  if a = b then raise exception 'same_branch'; end if;
  if q is null or q < 1 then raise exception 'bad_quantity'; end if;
  select name into pname from public.products where id = pid for update;
  if not found then raise exception 'product_missing:%', pid; end if;
  -- lock both rows in a fixed order so two transfers can't deadlock
  perform 1 from public.branch_stock where product_id = pid and variant = v and branch_id in (a, b) order by branch_id for update;
  select qty into cur_a from public.branch_stock where product_id = pid and variant = v and branch_id = a;
  if coalesce(cur_a, 0) < q then raise exception 'insufficient_stock:%', pid; end if;
  update public.branch_stock set qty = qty - q, updated_at = now() where product_id = pid and variant = v and branch_id = a;
  insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, v, b, q)
    on conflict (product_id, variant, branch_id) do update set qty = public.branch_stock.qty + excluded.qty, updated_at = now();
  select qty into cur_a from public.branch_stock where product_id = pid and variant = v and branch_id = a;
  select qty into cur_b from public.branch_stock where product_id = pid and variant = v and branch_id = b;
  insert into public.audit_log (actor_uid, actor_email, actor_name, actor_role, branch_id, action, entity, entity_id, summary, detail)
  values (actor->>'uid', actor->>'email', actor->>'name', actor->>'role', a, 'stock.transfer', 'stock', pid,
          format('%s%s: moved %s from %s to %s', coalesce(nullif(pname, ''), pid), case when v = '' then '' else ' (' || v || ')' end, q, a, b),
          jsonb_build_object('product', pname, 'variant', nullif(v, ''), 'qty', q, 'from', a, 'to', b,
                             'fromAfter', cur_a, 'toAfter', cur_b, 'note', note));
  return jsonb_build_object('from', a, 'to', b, 'fromAfter', cur_a, 'toAfter', cur_b);
end $$;

-- Scanner stock change at one branch. mode 'sale' takes val, mode 'count' sets the count to val.
create or replace function public.scan_stock(pid text, code text, mode text, val int, p_branch text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  prod public.products%rowtype;
  b text; cur int; nxt int; idx int; i int; vname text;
begin
  b := public.resolve_branch(p_branch);
  select * into prod from public.products where id = pid for update;
  if not found then raise exception 'This product no longer exists.'; end if;

  if prod.barcode is not null and prod.barcode = code then
    if prod.stock_count is null then raise exception 'This product does not track stock.'; end if;
    select qty into cur from public.branch_stock where product_id = pid and variant = '' and branch_id = b for update;
    cur := coalesce(cur, 0);
    if mode = 'sale' then
      if cur < val then raise exception 'Only % left at this branch — can''t deduct %.', cur, val; end if;
      nxt := cur - val;
    else
      nxt := val;
    end if;
    insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, '', b, nxt)
      on conflict (product_id, variant, branch_id) do update set qty = excluded.qty, updated_at = now();
    return jsonb_build_object('newStock', nxt, 'previousStock', cur, 'name', coalesce(nullif(prod.name,''), 'Product'),
      'productId', pid, 'productName', coalesce(nullif(prod.name,''), 'Product'), 'variantName', null,
      'unitPrice', prod.price, 'branch', b);
  end if;

  idx := null;
  for i in 0 .. jsonb_array_length(prod.flavors) - 1 loop
    if prod.flavors->i->>'barcode' = code then idx := i; exit; end if;
  end loop;
  if idx is null then raise exception 'This barcode is no longer on this product.'; end if;
  vname := coalesce(prod.flavors->idx->>'name', prod.flavors->idx->>'flavor', prod.flavors->idx->>'label', 'Variant');
  if nullif(prod.flavors->idx->>'stock', '') is null then raise exception 'This variant does not track stock.'; end if;

  select qty into cur from public.branch_stock where product_id = pid and variant = vname and branch_id = b for update;
  cur := coalesce(cur, 0);
  if mode = 'sale' then
    if cur < val then raise exception 'Only % left at this branch — can''t deduct %.', cur, val; end if;
    nxt := cur - val;
  else
    nxt := val;
  end if;
  insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, vname, b, nxt)
    on conflict (product_id, variant, branch_id) do update set qty = excluded.qty, updated_at = now();
  return jsonb_build_object('newStock', nxt, 'previousStock', cur,
    'name', coalesce(nullif(prod.name,''), 'Product') || ' — ' || vname,
    'productId', pid, 'productName', coalesce(nullif(prod.name,''), 'Product'), 'variantName', vname,
    'unitPrice', coalesce(nullif(prod.flavors->idx->>'price','')::numeric, prod.price), 'branch', b);
end $$;

-- Saves a sale at a branch (record_sale from step 7, now remembering the branch).
create or replace function public.record_sale(sale_id text, sale jsonb, movements jsonb, d text, u jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare inserted int; b text;
begin
  perform pg_advisory_xact_lock(hashtext('sale:' || sale_id));
  b := public.resolve_branch(nullif(sale->>'branch', ''));
  insert into public.pos_sales (id, receipt_no, total, customer_id, customer_name, payment_method, cashier_email, branch_id, data)
  values (
    sale_id, sale->>'receiptNo', coalesce((sale->>'total')::numeric, 0),
    nullif(sale->>'customerId',''), nullif(sale->>'customerName',''),
    sale->>'paymentMethod', sale->>'cashierEmail', b, sale
  )
  on conflict (id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then return jsonb_build_object('duplicate', true); end if;

  insert into public.stock_movements
    (id, product_id, product_name, variant_name, type, previous_stock, new_stock, unit_price,
     pos_sale_id, performed_by_email, performed_by_role, branch_id)
  select gen_random_uuid()::text, m->>'productId', m->>'productName', nullif(m->>'variantName',''), 'sale',
         nullif(m->>'previousStock','')::int, nullif(m->>'newStock','')::int, nullif(m->>'unitPrice','')::numeric,
         sale_id, sale->>'cashierEmail', sale->>'cashierRole', b
  from jsonb_array_elements(coalesce(movements, '[]'::jsonb)) m;

  perform public.bump_daily(d, u);
  return jsonb_build_object('duplicate', false);
end $$;

-- Saves a refund at the branch the sale was made at.
create or replace function public.record_refund(sale_id text, expected jsonb, upd jsonb, refund jsonb, refund_id text, movements jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare s public.pos_sales%rowtype; newtotal numeric;
begin
  select * into s from public.pos_sales where id = sale_id for update;
  if not found then raise exception 'sale_missing'; end if;
  if coalesce(s.data->'refundedQtys', 'null'::jsonb) is distinct from coalesce(expected, 'null'::jsonb) then
    raise exception 'sale_changed';
  end if;
  newtotal := (upd->>'refundedTotal')::numeric;
  if newtotal is null or newtotal > s.total + 0.001 or newtotal < s.refunded_total then
    raise exception 'bad_refund';
  end if;

  update public.pos_sales
     set data = data || jsonb_build_object(
           'refundedQtys', upd->'refundedQtys',
           'refundedTotal', upd->'refundedTotal',
           'refundStatus', upd->'refundStatus'),
         refunded_total = newtotal,
         refund_status = upd->>'refundStatus'
   where id = sale_id;

  insert into public.pos_refunds (id, sale_id, data) values (refund_id, sale_id, refund)
  on conflict (id) do nothing;

  insert into public.stock_movements
    (id, product_id, product_name, variant_name, type, previous_stock, new_stock, unit_price,
     pos_sale_id, pos_refund_id, performed_by_email, performed_by_role, branch_id)
  select gen_random_uuid()::text, m->>'productId', m->>'productName', nullif(m->>'variantName',''), 'return',
         nullif(m->>'previousStock','')::int, nullif(m->>'newStock','')::int, nullif(m->>'unitPrice','')::numeric,
         sale_id, refund_id, refund->>'cashierEmail', refund->>'cashierRole', s.branch_id
  from jsonb_array_elements(coalesce(movements, '[]'::jsonb)) m;

  return jsonb_build_object('ok', true, 'branch', s.branch_id);
end $$;

-- Saves the stock typed in the Inventory form for ONE branch, many products at once (all or nothing).
-- patches: [{ "id": "<product>", "set": { "": 12, "Cheese": 5 }, "keep": ["", "Cheese"] }]
--   set  = the counts typed for this branch ('' = the product itself, otherwise a variant name)
--   keep = every variant that still tracks stock; branch rows of the others (renamed/removed/untracked) are dropped
-- Other branches' counts are never touched, except when a variant stops existing.
create or replace function public.apply_stock_patch(patches jsonb, p_branch text, actor jsonb default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  pt jsonb; pid text; b text; k text; v int; prev int; keep text[]; pname text; changes jsonb;
begin
  b := public.resolve_branch(p_branch);
  for pt in select e.value from jsonb_array_elements(coalesce(patches, '[]'::jsonb)) as e(value) order by e.value->>'id' loop
    pid := pt->>'id';
    select name into pname from public.products where id = pid for update;
    if not found then continue; end if;
    keep := array(select jsonb_array_elements_text(coalesce(pt->'keep', '[]'::jsonb)));
    delete from public.branch_stock where product_id = pid and not (variant = any(keep));
    changes := '[]'::jsonb;
    for k, v in select e.key, (e.value)::int from jsonb_each_text(coalesce(pt->'set', '{}'::jsonb)) as e(key, value) loop
      if v < 0 then raise exception 'bad_quantity'; end if;
      select qty into prev from public.branch_stock where product_id = pid and variant = k and branch_id = b for update;
      insert into public.branch_stock (product_id, variant, branch_id, qty) values (pid, k, b, v)
        on conflict (product_id, variant, branch_id) do update set qty = excluded.qty, updated_at = now();
      if coalesce(prev, -1) <> v then
        changes := changes || jsonb_build_array(jsonb_build_object('variant', nullif(k, ''), 'before', coalesce(prev, 0), 'after', v));
      end if;
    end loop;
    if jsonb_array_length(changes) > 0 then
      insert into public.audit_log (actor_uid, actor_email, actor_name, actor_role, branch_id, action, entity, entity_id, summary, detail)
      values (actor->>'uid', actor->>'email', actor->>'name', actor->>'role', b, 'stock.set', 'stock', pid,
              format('%s: stock edited at %s (%s)', coalesce(nullif(pname, ''), pid), b,
                     (select string_agg(coalesce(c->>'variant', 'total') || ' ' || (c->>'before') || ' -> ' || (c->>'after'), ', ')
                        from jsonb_array_elements(changes) c)),
              jsonb_build_object('product', pname, 'changes', changes));
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Reports used by the Inventory page ("Branches") to prove the numbers add up
-- ---------------------------------------------------------------------------------------------
create or replace function public.branch_summary()
returns table (branch_id text, name text, products_stocked bigint, units bigint, out_of_stock bigint, low_stock bigint)
language sql
stable
security definer
set search_path = public
as $$
  select b.id, b.name,
         count(s.*) filter (where s.qty > 0),
         coalesce(sum(s.qty), 0),
         count(s.*) filter (where s.qty = 0),
         count(s.*) filter (where s.qty between 1 and 99)
    from public.branches b
    left join public.branch_stock s on s.branch_id = b.id
   where b.active
   group by b.id, b.name, b.sort_order
   order by b.sort_order;
$$;

-- Products whose all-branch total does not equal the sum of their branch rows. Should always be empty.
create or replace function public.stock_reconciliation()
returns table (product_id text, variant text, shown_total integer, branch_sum bigint)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, ''::text, p.stock_count, coalesce(sum(s.qty), 0)
    from public.products p
    left join public.branch_stock s on s.product_id = p.id and s.variant = ''
   where p.stock_count is not null
   group by p.id, p.stock_count
  having p.stock_count <> coalesce(sum(s.qty), 0)
  union all
  select p.id, coalesce(f.value->>'name', f.value->>'flavor', f.value->>'label'), (f.value->>'stock')::int, coalesce(sum(s.qty), 0)
    from public.products p
    cross join lateral jsonb_array_elements(p.flavors) as f(value)
    left join public.branch_stock s on s.product_id = p.id
         and s.variant = coalesce(f.value->>'name', f.value->>'flavor', f.value->>'label')
   where nullif(f.value->>'stock', '') is not null
   group by p.id, f.value
  having (f.value->>'stock')::int <> coalesce(sum(s.qty), 0);
$$;

-- ---------------------------------------------------------------------------------------------
-- 7. Locks: only the store-api function (service role) can call these
-- ---------------------------------------------------------------------------------------------
revoke all on function public.apply_sale(jsonb, text, text)                        from public, anon, authenticated;
revoke all on function public.restock(jsonb, text)                                 from public, anon, authenticated;
revoke all on function public.set_branch_stock(text, text, text, integer, jsonb, text) from public, anon, authenticated;
revoke all on function public.transfer_stock(text, text, text, text, integer, jsonb, text) from public, anon, authenticated;
revoke all on function public.scan_stock(text, text, text, int, text)              from public, anon, authenticated;
revoke all on function public.record_sale(text, jsonb, jsonb, text, jsonb)         from public, anon, authenticated;
revoke all on function public.record_refund(text, jsonb, jsonb, jsonb, text, jsonb) from public, anon, authenticated;
revoke all on function public.apply_stock_patch(jsonb, text, jsonb)                from public, anon, authenticated;
revoke all on function public.branch_stock_for(text, text[])                       from public, anon, authenticated;
revoke all on function public.stock_alert_rows(text, integer)                      from public, anon, authenticated;
revoke all on function public.branch_summary()                                     from public, anon, authenticated;
revoke all on function public.stock_reconciliation()                               from public, anon, authenticated;
revoke all on function public.branch_view(text, text)                              from public, anon, authenticated;
revoke all on function public.resolve_branch(text)                                 from public, anon, authenticated;
revoke all on function public.sync_stock_totals()                                  from public, anon, authenticated;
grant execute on function public.apply_sale(jsonb, text, text)                        to service_role;
grant execute on function public.restock(jsonb, text)                                 to service_role;
grant execute on function public.set_branch_stock(text, text, text, integer, jsonb, text) to service_role;
grant execute on function public.transfer_stock(text, text, text, text, integer, jsonb, text) to service_role;
grant execute on function public.scan_stock(text, text, text, int, text)              to service_role;
grant execute on function public.record_sale(text, jsonb, jsonb, text, jsonb)         to service_role;
grant execute on function public.record_refund(text, jsonb, jsonb, jsonb, text, jsonb) to service_role;
grant execute on function public.apply_stock_patch(jsonb, text, jsonb)                to service_role;
grant execute on function public.branch_stock_for(text, text[])                       to service_role;
grant execute on function public.stock_alert_rows(text, integer)                      to service_role;
grant execute on function public.branch_summary()                                     to service_role;
grant execute on function public.stock_reconciliation()                               to service_role;
grant execute on function public.branch_view(text, text)                              to service_role;
grant execute on function public.resolve_branch(text)                                 to service_role;
