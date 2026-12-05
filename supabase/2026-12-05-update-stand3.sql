-- =====================================================================
-- Hausputz – Datenbank-Update von Stand 2 auf Stand 3 (2026-12-05, App 1.2.0)
-- Komplett im Supabase SQL-Editor ausführen. Mehrfach ausführbar; Daten, Personen und Links bleiben erhalten.
-- Inhalt: mehrere Haushalte, Aufenthalt je Person, Bauteil in anderen Raum kopieren.
-- Der bisherige Bestand wird zum Standard-Haushalt "München".
-- Gleichwertig zum erneuten Ausführen von 2026-12-03-schema.sql (test/api.test.mjs prüft das).
-- =====================================================================

-- Voraussetzung: Stand 2. Fehlt er, bricht das Skript hier ab und ändert nichts.
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'items' and column_name = 'instructions') then
    raise exception 'Erst das Update auf Stand 2 ausführen (2026-12-05-update-stand2.sql), danach dieses.';
  end if;
end $$;

-- Haushalte: eigene Räume, Bauteile und Erledigungen je Haushalt. Der Standard-Haushalt ist das Zuhause:
-- Dort ist jede Person, solange sie keinen Aufenthalt woanders eingetragen hat.
create table if not exists public.households (
  id          bigint generated always as identity primary key,
  name        text not null,
  sort        int not null default 0,
  is_default  boolean not null default false,
  created_at  timestamptz not null default now()
);
create unique index if not exists households_default_once on public.households (is_default) where is_default;
create unique index if not exists households_name_once on public.households (lower(name));
alter table public.households enable row level security;
revoke all on table public.households from anon, authenticated;

-- Der bisherige Bestand wird zum Standard-Haushalt.
insert into public.households (name, sort, is_default)
select 'München', 0, true where not exists (select 1 from public.households);

-- Räume gehören zu einem Haushalt; je Haushalt gibt es einen Eintrag für übergreifende Bauteile.
alter table public.rooms add column if not exists household_id bigint references public.households(id);
update public.rooms set household_id = (select id from public.households where is_default) where household_id is null;
alter table public.rooms alter column household_id set not null;
drop index if exists public.rooms_whole_home_once;
create unique index if not exists rooms_whole_home_per_household on public.rooms (household_id) where is_whole_home;

-- Aufenthalt: Ein Eintrag mit Haushalt heißt "ist in dem Zeitraum dort", ohne Haushalt "unterwegs" (nirgends zuständig).
alter table public.absences add column if not exists household_id bigint references public.households(id);

-- Festgeschriebene Wochen gelten je Haushalt.
alter table public.week_assignments add column if not exists household_id bigint references public.households(id);
update public.week_assignments set household_id = (select id from public.households where is_default) where household_id is null;
alter table public.week_assignments alter column household_id set not null;
do $$
begin
  if (select array_length(conkey, 1) from pg_constraint where conrelid = 'public.week_assignments'::regclass and contype = 'p') = 1 then
    alter table public.week_assignments drop constraint week_assignments_pkey;
    alter table public.week_assignments add primary key (household_id, week_start);
  end if;
end $$;

-- Gesamter Stand als JSON (die App rechnet Fälligkeit und Zuständigkeit selbst, siehe public/lib/logic.js)
create or replace function public.app_state(me public.persons) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'schema', 3,   -- Stand der Datenbank; die App blendet Funktionen danach ein
    'today', public.app_today(),
    'me', jsonb_build_object('id', me.id, 'name', me.name),
    'persons', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'active', p.active, 'sort', p.sort) order by p.sort, p.id)
                         from public.persons p), '[]'::jsonb),
    'households', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'name', h.name, 'sort', h.sort, 'is_default', h.is_default) order by h.is_default desc, h.sort, h.id)
                            from public.households h), '[]'::jsonb),
    'rooms', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'sort', r.sort, 'is_whole_home', r.is_whole_home, 'household_id', r.household_id) order by r.is_whole_home desc, r.sort, r.id)
                       from public.rooms r), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'room_id', i.room_id,
                         'turnus', case when i.turnus_n is null then null else jsonb_build_object('n', i.turnus_n, 'unit', i.turnus_unit) end,
                         'archived', i.archived, 'postponed_until', i.postponed_until, 'postpone_count', i.postpone_count, 'sort', i.sort,
                         'instructions', i.instructions)
                         order by i.sort, i.id) from public.items i), '[]'::jsonb),
    'completions', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'item_id', c.item_id, 'person_id', c.person_id, 'done_on', c.done_on, 'created_at', c.created_at)
                             order by c.done_on, c.id) from public.completions c), '[]'::jsonb),
    'absences', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'person_id', a.person_id, 'from_date', a.from_date, 'to_date', a.to_date, 'household_id', a.household_id)
                          order by a.from_date, a.id) from public.absences a), '[]'::jsonb),
    'settings', (select jsonb_build_object('start_monday', s.start_monday, 'start_person_id', s.start_person_id) from public.settings s where s.id = 1),
    -- 'frozen': Standard-Haushalt in der Form bis Stand 2 (für ältere App-Versionen); 'frozen_all': je Haushalt
    'frozen', coalesce((select jsonb_object_agg(w.week_start, w.person_id) from public.week_assignments w
                        join public.households h on h.id = w.household_id where h.is_default), '{}'::jsonb),
    'frozen_all', coalesce((select jsonb_object_agg(f.household_id::text, f.weeks)
                            from (select w.household_id, jsonb_object_agg(w.week_start, w.person_id) as weeks
                                  from public.week_assignments w group by w.household_id) f), '{}'::jsonb)
  )
$$;

-- Raum anlegen (p_id null; im Haushalt p_household_id, ohne Angabe im Standard-Haushalt) oder umbenennen.
-- Ein Raumname ist je Haushalt nur einmal möglich.
drop function if exists public.api_save_room(text, bigint, text);
create or replace function public.api_save_room(p_token text, p_id bigint, p_name text, p_household_id bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  n text := public.app_clean(p_name, 60);
  hid bigint;
begin
  if length(n) < 1 then raise exception 'Name fehlt' using errcode = 'PT400'; end if;
  if p_id is null then
    select id into hid from public.households where id = p_household_id or (p_household_id is null and is_default);
    if hid is null then raise exception 'Haushalt unbekannt' using errcode = 'PT404'; end if;
  else
    select household_id into hid from public.rooms where id = p_id;
    if hid is null then raise exception 'Raum unbekannt' using errcode = 'PT404'; end if;
  end if;
  if exists (select 1 from public.rooms where household_id = hid and lower(name) = lower(n) and id is distinct from p_id) then
    raise exception 'Raum gibt es schon' using errcode = 'PT409';
  end if;
  if p_id is null then
    insert into public.rooms (name, sort, household_id) values (n, coalesce((select max(sort) + 1 from public.rooms), 1), hid);
  else
    update public.rooms set name = n where id = p_id;
  end if;
  return public.app_state(me);
end $$;

-- Haushalt anlegen (p_id null; er bekommt den Eintrag "Ganzes Haus" für übergreifende Bauteile) oder umbenennen.
create or replace function public.api_save_household(p_token text, p_id bigint, p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  n text := public.app_clean(p_name, 40);
  new_id bigint;
begin
  if length(n) < 1 then raise exception 'Name fehlt' using errcode = 'PT400'; end if;
  if p_id is null then
    insert into public.households (name, sort) values (n, coalesce((select max(sort) + 1 from public.households), 1)) returning id into new_id;
    insert into public.rooms (name, sort, is_whole_home, household_id) values ('Ganzes Haus', 0, true, new_id);
  else
    update public.households set name = n where id = p_id;
    if not found then raise exception 'Haushalt unbekannt' using errcode = 'PT404'; end if;
  end if;
  return public.app_state(me);
exception when unique_violation then
  raise exception 'Haushalt gibt es schon' using errcode = 'PT409';
end $$;

-- Bauteil in einen anderen Raum kopieren (auch in einen anderen Haushalt): Name, Turnus und Anleitung.
-- Erledigungen werden nicht kopiert; die Kopie gilt als noch nie erledigt.
create or replace function public.api_copy_item(p_token text, p_item_id bigint, p_room_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  if not exists (select 1 from public.rooms where id = p_room_id) then raise exception 'Raum unbekannt' using errcode = 'PT404'; end if;
  insert into public.items (name, room_id, turnus_n, turnus_unit, instructions, sort)
  select i.name, p_room_id, i.turnus_n, i.turnus_unit, i.instructions, coalesce((select max(sort) + 1 from public.items), 1)
  from public.items i where i.id = p_item_id;
  if not found then raise exception 'Bauteil unbekannt' using errcode = 'PT404'; end if;
  return public.app_state(me);
exception when unique_violation then
  raise exception 'Dieses Bauteil gibt es in dem Raum schon' using errcode = 'PT409';
end $$;

-- Aufenthalt oder Abwesenheit anlegen (p_id null) oder ändern; jede Person darf für alle eintragen.
-- p_household_id: Haushalt, in dem die Person in dem Zeitraum ist; null = unterwegs (nirgends zuständig).
-- Beim Anlegen ohne p_person_id gilt der Eintrag für alle aktiven Personen. Gleiche Einträge entstehen nur einmal.
drop function if exists public.api_save_absence(text, bigint, bigint, date, date);
create or replace function public.api_save_absence(p_token text, p_id bigint, p_person_id bigint, p_from date, p_to date, p_household_id bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  if p_person_id is not null or p_id is not null then perform public.app_check_person(p_person_id); end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Zeitraum ungültig' using errcode = 'PT400'; end if;
  if p_household_id is not null then
    if not exists (select 1 from public.households where id = p_household_id) then raise exception 'Haushalt unbekannt' using errcode = 'PT404'; end if;
    if exists (select 1 from public.households where id = p_household_id and is_default) then
      raise exception 'Für den Standard-Haushalt ist kein Eintrag nötig' using errcode = 'PT400';
    end if;
  end if;
  if p_id is null then
    insert into public.absences (person_id, from_date, to_date, household_id)
    select p.id, p_from, p_to, p_household_id from public.persons p
    where (p.id = p_person_id or (p_person_id is null and p.active))
      and not exists (select 1 from public.absences a where a.person_id = p.id and a.from_date = p_from and a.to_date = p_to
                      and a.household_id is not distinct from p_household_id)
    order by p.sort, p.id;
  else
    update public.absences set person_id = p_person_id, from_date = p_from, to_date = p_to, household_id = p_household_id where id = p_id;
    if not found then raise exception 'Abwesenheit unbekannt' using errcode = 'PT404'; end if;
  end if;
  return public.app_state(me);
end $$;

-- Abgeschlossene Wochen festschreiben: p_weeks = [{"week_start":"2026-12-07","person_id":1|null,"household_id":1}, …]
-- Ohne household_id gilt der Standard-Haushalt. Nur Wochen vor der laufenden; Festgeschriebenes bleibt unverändert.
create or replace function public.api_freeze_weeks(p_token text, p_weeks jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  cur date := public.app_today() - (extract(isodow from public.app_today())::int - 1);
begin
  insert into public.week_assignments (household_id, week_start, person_id)
  select h.id, (w->>'week_start')::date, nullif(w->>'person_id', '')::bigint
  from jsonb_array_elements(coalesce(p_weeks, '[]'::jsonb)) w
  join public.households h on h.id = coalesce(nullif(w->>'household_id', '')::bigint, (select id from public.households where is_default))
  where (w->>'week_start')::date < cur and extract(isodow from (w->>'week_start')::date) = 1
  on conflict (household_id, week_start) do nothing;
  return public.app_state(me);
end $$;

-- Rechte wie bei allen api_*-Funktionen: nur über die Supabase-Schnittstelle aufrufbar
revoke execute on function public.api_save_room(text, bigint, text, bigint), public.api_save_household(text, bigint, text),
  public.api_copy_item(text, bigint, bigint), public.api_save_absence(text, bigint, bigint, date, date, bigint) from public, anon, authenticated;
grant execute on function public.api_save_room(text, bigint, text, bigint), public.api_save_household(text, bigint, text),
  public.api_copy_item(text, bigint, bigint), public.api_save_absence(text, bigint, bigint, date, date, bigint) to anon, authenticated;

-- Supabase-Schnittstelle (PostgREST) die neuen Funktionen sofort bekannt machen
notify pgrst, 'reload schema';
