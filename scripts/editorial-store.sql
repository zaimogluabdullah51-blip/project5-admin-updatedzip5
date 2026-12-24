-- Run once in a transaction together with the initial verified snapshot.
create table public.editorial_snapshots (
  revision bigint primary key check (revision > 0),
  payload text not null check (length(payload) > 0),
  created_at timestamptz not null default now()
);
alter table public.editorial_snapshots enable row level security;
revoke all on public.editorial_snapshots from public, anon, authenticated, service_role;
grant select, insert on public.editorial_snapshots to service_role;

create function public.trim_editorial_snapshots() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.editorial_snapshots where revision <= new.revision - 32;
  return null;
end;
$$;
revoke all on function public.trim_editorial_snapshots() from public, anon, authenticated, service_role;
create trigger editorial_retention after insert on public.editorial_snapshots
for each row execute function public.trim_editorial_snapshots();
notify pgrst, 'reload schema';
