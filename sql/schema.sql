-- Pulse chat schema for Supabase.
-- Run this entire script in the Supabase SQL Editor (Dashboard → SQL → New query).
-- Safe to run again: policies, functions, and triggers are replaced.

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique,
  display_name text not null,
  email text not null,
  avatar_url text,
  bio text,
  status text not null default 'offline',
  last_seen timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references public.profiles (id) on delete cascade,
  user_b uuid not null references public.profiles (id) on delete cascade,
  last_message text,
  last_message_at timestamptz,
  last_sender_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.read_receipts (
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  last_read_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);

alter table public.profiles add column if not exists avatar_url text;
alter table public.profiles add column if not exists bio text;
alter table public.profiles add column if not exists status text;
alter table public.profiles add column if not exists last_seen timestamptz;
alter table public.profiles add column if not exists updated_at timestamptz;
alter table public.conversations add column if not exists last_message text;
alter table public.conversations add column if not exists last_message_at timestamptz;
alter table public.conversations add column if not exists last_sender_id uuid;

alter table public.profiles drop constraint if exists profiles_username_format;
alter table public.profiles add constraint profiles_username_format
  check (username ~ '^[a-z0-9_]{3,20}$');

alter table public.profiles drop constraint if exists profiles_display_name_len;
alter table public.profiles add constraint profiles_display_name_len
  check (char_length(btrim(display_name)) between 1 and 40);

alter table public.profiles drop constraint if exists profiles_bio_len;
alter table public.profiles add constraint profiles_bio_len
  check (bio is null or char_length(bio) <= 160);

alter table public.profiles drop constraint if exists profiles_status_check;
alter table public.profiles add constraint profiles_status_check
  check (status in ('online', 'offline'));

alter table public.conversations drop constraint if exists conversations_pair_key;
alter table public.conversations add constraint conversations_pair_key unique (user_a, user_b);

alter table public.conversations drop constraint if exists conversations_order_check;
alter table public.conversations add constraint conversations_order_check
  check (user_a < user_b and user_a <> user_b);

alter table public.messages drop constraint if exists messages_body_len;
alter table public.messages add constraint messages_body_len
  check (char_length(btrim(body)) between 1 and 4000);

create index if not exists profiles_display_name_idx on public.profiles (display_name);
create index if not exists profiles_email_lower_idx on public.profiles (lower(email));
create index if not exists profiles_username_trgm_idx on public.profiles using gin (username gin_trgm_ops);
create index if not exists profiles_display_trgm_idx on public.profiles using gin (display_name gin_trgm_ops);
create index if not exists conversations_user_a_idx on public.conversations (user_a);
create index if not exists conversations_user_b_idx on public.conversations (user_b);
create index if not exists conversations_updated_idx on public.conversations (updated_at desc);
create index if not exists messages_conversation_created_idx on public.messages (conversation_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op is null then
    raise exception 'Internal trigger only';
  end if;
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.protect_profile_columns()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op is null then
    raise exception 'Internal trigger only';
  end if;
  new.id := old.id;
  new.created_at := old.created_at;
  -- Signed-in users cannot rewrite the email copied from Auth.
  -- The auth sync trigger runs without an end-user JWT and may update it.
  if auth.uid() is not null then
    new.email := old.email;
  end if;
  return new;
end;
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  supplied text;
  uname text;
  dname text;
begin
  if tg_op is null then
    raise exception 'Internal trigger only';
  end if;

  supplied := nullif(btrim(coalesce(new.raw_user_meta_data->>'username', '')), '');
  if supplied is not null then
    uname := lower(supplied);
    if uname !~ '^[a-z0-9_]{3,20}$' then
      raise exception 'Username must be 3-20 characters: letters, numbers, underscore';
    end if;
    if exists (select 1 from public.profiles where lower(username) = uname) then
      raise exception 'Username already taken';
    end if;
  else
    uname := lower(regexp_replace(split_part(coalesce(new.email, 'user'), '@', 1), '[^a-z0-9_]', '', 'g'));
    if length(uname) < 3 then
      uname := 'user_' || substr(replace(new.id::text, '-', ''), 1, 8);
    end if;
    uname := substr(uname, 1, 20);
    while exists (select 1 from public.profiles where lower(username) = uname) loop
      uname := substr(uname, 1, 16) || substr(md5(random()::text), 1, 4);
    end loop;
  end if;

  dname := btrim(coalesce(new.raw_user_meta_data->>'display_name', uname));
  if dname = '' then
    dname := uname;
  end if;
  dname := substr(dname, 1, 40);

  insert into public.profiles (id, username, display_name, email)
  values (new.id, uname, dname, lower(coalesce(new.email, '')));

  return new;
end;
$$;

create or replace function public.sync_user_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op is null then
    raise exception 'Internal trigger only';
  end if;
  if new.email is distinct from old.email then
    update public.profiles
    set email = lower(coalesce(new.email, email)),
        updated_at = now()
    where id = new.id;
  end if;
  return new;
end;
$$;

create or replace function public.refresh_conversation_preview()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  cid uuid;
  lm_body text;
  lm_at timestamptz;
  lm_sender uuid;
begin
  if tg_op is null then
    raise exception 'Internal trigger only';
  end if;

  cid := coalesce(new.conversation_id, old.conversation_id);

  select m.body, m.created_at, m.sender_id
  into lm_body, lm_at, lm_sender
  from public.messages m
  where m.conversation_id = cid
  order by m.created_at desc
  limit 1;

  update public.conversations
  set last_message = lm_body,
      last_message_at = lm_at,
      last_sender_id = lm_sender,
      updated_at = coalesce(lm_at, updated_at)
  where id = cid;

  return coalesce(new, old);
end;
$$;

create or replace function public.username_available(name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (
    select 1
    from public.profiles p
    where lower(p.username) = lower(btrim(coalesce(name, '')))
      and p.id is distinct from auth.uid()
  );
$$;

create or replace function public.current_profile()
returns table (
  id uuid,
  username text,
  display_name text,
  email text,
  avatar_url text,
  bio text,
  status text,
  last_seen timestamptz,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    p.id,
    p.username,
    p.display_name,
    p.email,
    p.avatar_url,
    p.bio,
    p.status,
    p.last_seen,
    p.created_at
  from public.profiles p
  where p.id = auth.uid();
$$;

create or replace function public.search_profiles(raw_query text)
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  bio text,
  status text,
  last_seen timestamptz,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  term text;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  term := btrim(coalesce(raw_query, ''));
  if char_length(term) > 80 then
    raise exception 'Search is too long';
  end if;

  if term ~* '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    return query
      select p.id, p.username, p.display_name, p.avatar_url, p.bio, p.status, p.last_seen, p.created_at
      from public.profiles p
      where p.id <> auth.uid()
        and lower(p.email) = lower(term)
      limit 5;
    return;
  end if;

  if term = '' then
    return query
      select p.id, p.username, p.display_name, p.avatar_url, p.bio, p.status, p.last_seen, p.created_at
      from public.profiles p
      where p.id <> auth.uid()
      order by p.display_name
      limit 100;
    return;
  end if;

  term := replace(replace(replace(term, '\', '\\'), '%', '\%'), '_', '\_');

  return query
    select p.id, p.username, p.display_name, p.avatar_url, p.bio, p.status, p.last_seen, p.created_at
    from public.profiles p
    where p.id <> auth.uid()
      and (
        p.username ilike '%' || term || '%' escape '\'
        or p.display_name ilike '%' || term || '%' escape '\'
      )
    order by p.display_name
    limit 50;
end;
$$;

create or replace function public.get_or_create_conversation(other_user uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  low uuid;
  high uuid;
  cid uuid;
begin
  if me is null then
    raise exception 'Not authenticated';
  end if;
  if other_user is null or other_user = me then
    raise exception 'Choose someone else to message';
  end if;
  if not exists (select 1 from public.profiles where id = other_user) then
    raise exception 'User not found';
  end if;

  if me < other_user then
    low := me;
    high := other_user;
  else
    low := other_user;
    high := me;
  end if;

  select c.id into cid
  from public.conversations c
  where c.user_a = low and c.user_b = high;

  if cid is not null then
    return cid;
  end if;

  begin
    insert into public.conversations (user_a, user_b)
    values (low, high)
    returning id into cid;
  exception
    when unique_violation then
      select c.id into cid
      from public.conversations c
      where c.user_a = low and c.user_b = high;
  end;

  return cid;
end;
$$;

revoke all on function public.touch_updated_at() from public, anon;
revoke all on function public.protect_profile_columns() from public, anon;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.sync_user_email() from public, anon, authenticated;
revoke all on function public.refresh_conversation_preview() from public, anon;
revoke all on function public.username_available(text) from public;
revoke all on function public.current_profile() from public, anon;
revoke all on function public.search_profiles(text) from public, anon;
revoke all on function public.get_or_create_conversation(uuid) from public, anon;

grant execute on function public.touch_updated_at() to authenticated;
grant execute on function public.protect_profile_columns() to authenticated;
grant execute on function public.refresh_conversation_preview() to authenticated;
grant execute on function public.username_available(text) to anon, authenticated;
grant execute on function public.current_profile() to authenticated;
grant execute on function public.search_profiles(text) to authenticated;
grant execute on function public.get_or_create_conversation(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    grant execute on function public.handle_new_user() to supabase_auth_admin;
    grant execute on function public.sync_user_email() to supabase_auth_admin;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.handle_new_user() to service_role;
    grant execute on function public.sync_user_email() to service_role;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch
before update on public.profiles
for each row execute function public.touch_updated_at();

drop trigger if exists profiles_protect on public.profiles;
create trigger profiles_protect
before update on public.profiles
for each row execute function public.protect_profile_columns();

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

drop trigger if exists on_auth_user_email_updated on auth.users;
create trigger on_auth_user_email_updated
after update of email on auth.users
for each row execute function public.sync_user_email();

drop trigger if exists messages_preview on public.messages;
create trigger messages_preview
after insert or delete on public.messages
for each row execute function public.refresh_conversation_preview();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.read_receipts enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
for select to authenticated
using (true);

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles
for insert to authenticated
with check (
  id = auth.uid()
  and email = lower(coalesce(auth.jwt() ->> 'email', ''))
);

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
for update to authenticated
using (id = auth.uid())
with check (id = auth.uid());

drop policy if exists conversations_select on public.conversations;
create policy conversations_select on public.conversations
for select to authenticated
using (auth.uid() = user_a or auth.uid() = user_b);

drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages
for select to authenticated
using (
  exists (
    select 1
    from public.conversations c
    where c.id = conversation_id
      and (c.user_a = auth.uid() or c.user_b = auth.uid())
  )
);

drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages
for insert to authenticated
with check (
  sender_id = auth.uid()
  and exists (
    select 1
    from public.conversations c
    where c.id = conversation_id
      and (c.user_a = auth.uid() or c.user_b = auth.uid())
  )
);

drop policy if exists messages_delete on public.messages;
create policy messages_delete on public.messages
for delete to authenticated
using (sender_id = auth.uid());

drop policy if exists receipts_select on public.read_receipts;
create policy receipts_select on public.read_receipts
for select to authenticated
using (user_id = auth.uid());

drop policy if exists receipts_insert on public.read_receipts;
create policy receipts_insert on public.read_receipts
for insert to authenticated
with check (
  user_id = auth.uid()
  and exists (
    select 1
    from public.conversations c
    where c.id = conversation_id
      and (c.user_a = auth.uid() or c.user_b = auth.uid())
  )
);

drop policy if exists receipts_update on public.read_receipts;
create policy receipts_update on public.read_receipts
for update to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());

revoke all on public.profiles from anon, authenticated;
revoke all on public.conversations from anon, authenticated;
revoke all on public.messages from anon, authenticated;
revoke all on public.read_receipts from anon, authenticated;

grant select (
  id, username, display_name, avatar_url, bio, status, last_seen, created_at, updated_at
) on public.profiles to authenticated;

grant insert (
  id, username, display_name, email, avatar_url, bio, status, last_seen
) on public.profiles to authenticated;

grant update (
  username, display_name, avatar_url, bio, status, last_seen, updated_at
) on public.profiles to authenticated;

grant select on public.conversations to authenticated;
grant select, insert, delete on public.messages to authenticated;
grant select, insert, update on public.read_receipts to authenticated;

-- Email is not granted on profiles. Own email comes from current_profile().
-- Exact email lookup goes through search_profiles(), which returns public fields only.
-- Conversations are created only by get_or_create_conversation().

-- ---------------------------------------------------------------------------
-- Profile pictures
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'avatars',
  'avatars',
  true,
  2097152,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists avatars_public_read on storage.objects;
create policy avatars_public_read on storage.objects
for select to public
using (bucket_id = 'avatars');

drop policy if exists avatars_insert_own on storage.objects;
create policy avatars_insert_own on storage.objects
for insert to authenticated
with check (
  bucket_id = 'avatars'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists avatars_update_own on storage.objects;
create policy avatars_update_own on storage.objects
for update to authenticated
using (
  bucket_id = 'avatars'
  and (storage.foldername(name))[1] = auth.uid()::text
)
with check (
  bucket_id = 'avatars'
  and (storage.foldername(name))[1] = auth.uid()::text
);

drop policy if exists avatars_delete_own on storage.objects;
create policy avatars_delete_own on storage.objects
for delete to authenticated
using (
  bucket_id = 'avatars'
  and (storage.foldername(name))[1] = auth.uid()::text
);

-- ---------------------------------------------------------------------------
-- Realtime
-- ---------------------------------------------------------------------------

alter table public.messages replica identity full;
alter table public.conversations replica identity full;
alter table public.profiles replica identity full;

do $$
begin
  begin
    alter publication supabase_realtime add table public.messages;
  exception
    when duplicate_object then null;
    when undefined_object then
      raise notice 'Enable Replication for public.messages in the Supabase dashboard.';
  end;
  begin
    alter publication supabase_realtime add table public.conversations;
  exception
    when duplicate_object then null;
    when undefined_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.profiles;
  exception
    when duplicate_object then null;
    when undefined_object then null;
  end;
end $$;

notify pgrst, 'reload schema';
