-- 在自己的 Supabase 项目 SQL Editor 中执行一次。该表仅供服务端访问。
begin;
create table if not exists public.avalon_experiences (
  kind text not null check (kind = 'experience'),
  id text not null,
  data jsonb not null check (
    jsonb_typeof(data) = 'object' and data ? 'pool' and data ? 'text'
    and data - 'pool' - 'text' = '{}'::jsonb
    and data->>'pool' in ('general','merlin','percival','loyal','morgana','assassin','minion')
    and jsonb_typeof(data->'text') = 'string' and length(trim(data->>'text')) between 1 and 800
  ),
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);
-- 已有数据库升级时放宽经验分类，保留原有内容约束。
alter table public.avalon_experiences drop constraint if exists avalon_experiences_data_check;
alter table public.avalon_experiences add constraint avalon_experiences_data_check check (
 jsonb_typeof(data)='object' and data ? 'pool' and data ? 'text'
 and data - 'pool' - 'text'='{}'::jsonb
 and data->>'pool' in ('general','merlin','percival','loyal','morgana','assassin','minion')
 and jsonb_typeof(data->'text')='string' and length(trim(data->>'text')) between 1 and 800
);
alter table public.avalon_experiences enable row level security;
revoke all on public.avalon_experiences from anon, authenticated;
grant select, insert, update, delete on public.avalon_experiences to service_role;

-- 所有经验写操作使用同一事务锁，使压缩的检查与替换不可被并发写入穿插。
create or replace function public.avalon_lock_experiences()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  perform pg_advisory_xact_lock(742391065);
  return null;
end;
$$;
drop trigger if exists avalon_experiences_write_lock on public.avalon_experiences;
create trigger avalon_experiences_write_lock before insert or update or delete
on public.avalon_experiences for each statement execute function public.avalon_lock_experiences();
revoke all on function public.avalon_lock_experiences() from public, anon, authenticated;
grant execute on function public.avalon_lock_experiences() to service_role;

create or replace function public.avalon_replace_experience_pool(target_pool text, expected jsonb, replacements jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare current_pool jsonb;
begin
  perform pg_advisory_xact_lock(742391065);
  if target_pool not in ('general','merlin','percival','loyal','morgana','assassin','minion')
    or jsonb_typeof(expected) is distinct from 'array'
    or jsonb_typeof(replacements) is distinct from 'array'
    or jsonb_array_length(replacements) <> 5 then raise exception 'Invalid compression'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'revision',revision,'data',data) order by id), '[]'::jsonb)
    into current_pool from public.avalon_experiences where kind='experience' and data->>'pool'=target_pool;
  if current_pool <> (select coalesce(jsonb_agg(e order by e->>'id'),'[]'::jsonb) from jsonb_array_elements(expected) e) then
    return jsonb_build_object('replaced',false);
  end if;
  if exists(select 1 from jsonb_array_elements(replacements) e where e->'data'->>'pool' is distinct from target_pool) then
    raise exception 'Wrong pool';
  end if;
  delete from public.avalon_experiences where kind='experience' and data->>'pool'=target_pool;
  insert into public.avalon_experiences(kind,id,data)
    select 'experience',e->>'id',e->'data' from jsonb_array_elements(replacements) e;
  return jsonb_build_object('replaced',true,'count',5);
end;
$$;
revoke all on function public.avalon_replace_experience_pool(text,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.avalon_replace_experience_pool(text,jsonb,jsonb) to service_role;

-- 整批导入在一个事务中完成；同 ID 已存在的记录保留原值。
create or replace function public.avalon_import_experiences(incoming jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare added integer;
begin
  if jsonb_typeof(incoming) <> 'array' then
    raise exception 'incoming must be an array';
  end if;
  insert into public.avalon_experiences (kind, id, data, revision, updated_at)
    select entry->>'kind', entry->>'id', entry->'data',
      coalesce((entry->>'revision')::integer, 1),
      coalesce((entry->>'updatedAt')::timestamptz, now())
    from jsonb_array_elements(incoming) as entry
    on conflict (kind, id) do nothing;
  get diagnostics added = row_count;
  return jsonb_build_object('imported', added, 'skipped', jsonb_array_length(incoming) - added);
end;
$$;
revoke all on function public.avalon_import_experiences(jsonb) from public, anon, authenticated;
grant execute on function public.avalon_import_experiences(jsonb) to service_role;

-- 一次快照读取，避免并发复盘期间导出到不完整的关联记录。
create or replace function public.avalon_export_experiences()
returns jsonb language sql stable security invoker set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'kind', kind, 'id', id, 'data', data, 'revision', revision, 'updatedAt', updated_at
  ) order by kind, id), '[]'::jsonb) from public.avalon_experiences;
$$;
revoke all on function public.avalon_export_experiences() from public, anon, authenticated;
grant execute on function public.avalon_export_experiences() to service_role;
commit;
