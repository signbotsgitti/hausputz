-- =====================================================================
-- Hausputz – Supabase: Schema + API als SQL-Funktionen (RPC)
-- Komplett im Supabase SQL-Editor ausführen. Idempotent (mehrfach ausführbar): Ein erneuter Lauf auf einer
-- bestehenden Datenbank ist zugleich das Update (neue Spalten, Indizes und Funktionen; Daten bleiben erhalten).
-- Stand 2 (2026-12-05): Anleitung je Bauteil, Schutz vor doppelten Bauteilen (siehe Abschnitt "Update").
-- Stand 3 (2026-12-05): mehrere Haushalte, Aufenthalt je Person, Bauteil in anderen Raum kopieren.
-- Zugriff ausschließlich über api_*-Funktionen (security definer) mit persönlichem
-- Token; alle Tabellen sind per Row Level Security ohne Policies gesperrt.
-- Tagesangaben sind reine Daten (date), keine Zeitstempel.
-- =====================================================================

create table if not exists public.persons (
  id          bigint generated always as identity primary key,
  token       text not null unique,
  name        text not null,
  active      boolean not null default true,
  sort        int not null default 0,
  invited_by  bigint references public.persons(id),
  created_at  timestamptz not null default now()
);

create table if not exists public.rooms (
  id            bigint generated always as identity primary key,
  name          text not null,
  sort          int not null default 0,
  is_whole_home boolean not null default false,   -- fester Eintrag "Ganze Wohnung" (je Haushalt einer, siehe Stand 3)
  created_at    timestamptz not null default now()
);

create table if not exists public.items (
  id              bigint generated always as identity primary key,
  name            text not null,
  room_id         bigint not null references public.rooms(id),
  turnus_n        int check (turnus_n is null or turnus_n > 0),
  turnus_unit     text check (turnus_unit is null or turnus_unit in ('days','weeks','months')),
  archived        boolean not null default false,
  postponed_until date,
  postpone_count  int not null default 0,
  sort            int not null default 0,
  created_at      timestamptz not null default now(),
  check ((turnus_n is null) = (turnus_unit is null))
);

-- Erledigungen als Protokoll; die Oberfläche zeigt nur die letzte je Bauteil.
create table if not exists public.completions (
  id          bigint generated always as identity primary key,
  item_id     bigint not null references public.items(id) on delete cascade,
  person_id   bigint not null references public.persons(id),
  done_on     date not null,
  created_at  timestamptz not null default now()
);
create index if not exists completions_item_idx on public.completions (item_id, done_on desc, id desc);

create table if not exists public.absences (
  id          bigint generated always as identity primary key,
  person_id   bigint not null references public.persons(id),
  from_date   date not null,
  to_date     date not null,
  created_at  timestamptz not null default now(),
  check (to_date >= from_date)
);

create table if not exists public.settings (
  id               int primary key default 1 check (id = 1),
  start_monday     date not null,
  start_person_id  bigint references public.persons(id),
  updated_at       timestamptz not null default now()
);

-- Abgeschlossene Wochen bleiben festgeschrieben (person_id null = "Plan ruht").
create table if not exists public.week_assignments (
  week_start  date primary key,
  person_id   bigint references public.persons(id),
  frozen_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Update auf Stand 2 (läuft auch auf einer frischen Datenbank ohne Wirkung durch)
-- ---------------------------------------------------------------------
-- Anleitung je Bauteil: freier Text, wie die Arbeit zu tun ist (Zeilenumbrüche bleiben erhalten).
alter table public.items add column if not exists instructions text
  check (instructions is null or char_length(instructions) <= 4000);

-- Doppelte Bauteile zusammenführen: gleicher Raum, gleicher Name (Groß-/Kleinschreibung egal), nicht archiviert.
-- Es bleibt jeweils der älteste Eintrag. Die Erledigungen der Kopien wandern zu ihm; fehlt ihm Turnus oder
-- Anleitung, übernimmt er sie von einer Kopie. Danach werden die Kopien gelöscht. Sobald der Index darunter
-- steht, können keine neuen Duplikate entstehen; bei späteren Läufen findet dieser Block nichts mehr.
do $$
declare g record; d record;
begin
  for g in
    select min(id) as keep_id, array_agg(id) as ids
    from public.items where not archived
    group by room_id, lower(name) having count(*) > 1
  loop
    for d in select * from public.items where id = any(g.ids) and id <> g.keep_id order by id loop
      update public.items k set
        turnus_n        = case when k.turnus_n is null then d.turnus_n else k.turnus_n end,
        turnus_unit     = case when k.turnus_n is null then d.turnus_unit else k.turnus_unit end,
        instructions    = coalesce(k.instructions, d.instructions),
        postponed_until = greatest(k.postponed_until, d.postponed_until),
        postpone_count  = greatest(k.postpone_count, d.postpone_count)
      where k.id = g.keep_id;
      update public.completions set item_id = g.keep_id where item_id = d.id;
      delete from public.items where id = d.id;
    end loop;
  end loop;
end $$;

-- Ein Bauteilname darf je Raum nur einmal aktiv vorkommen (archivierte zählen nicht). Das ist die harte Sperre
-- gegen Duplikate, egal wodurch ein zweites Anlegen ausgelöst wird (Mehrfachtipp, Wiederholung nach Funkloch).
create unique index if not exists items_room_name_once on public.items (room_id, lower(name)) where not archived;

-- ---------------------------------------------------------------------
-- Update auf Stand 3: mehrere Haushalte (läuft auch auf einer frischen Datenbank durch)
-- ---------------------------------------------------------------------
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

alter table public.persons          enable row level security;
alter table public.rooms            enable row level security;
alter table public.items            enable row level security;
alter table public.completions      enable row level security;
alter table public.absences         enable row level security;
alter table public.settings         enable row level security;
alter table public.week_assignments enable row level security;
revoke all on all tables in schema public from anon, authenticated;

-- ---------------------------------------------------------------------
-- Interne Helfer (nicht für anon freigegeben)
-- ---------------------------------------------------------------------
create or replace function public.app_today() returns date
language sql stable as $$ select (now() at time zone 'Europe/Berlin')::date $$;

create or replace function public.app_new_token() returns text
language sql volatile as $$ select replace(gen_random_uuid()::text, '-', '') $$;

create or replace function public.app_clean(p text, p_max int) returns text
language sql immutable as $$ select left(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), p_max) $$;

create or replace function public.app_me(p_token text) returns public.persons
language plpgsql stable as $$
declare m public.persons;
begin
  if p_token is null or p_token !~ '^[0-9a-fA-F]{16,64}$' then
    raise exception 'Ungültiger Link' using errcode = 'PT401';
  end if;
  select * into m from public.persons where token = p_token;
  if not found then raise exception 'Ungültiger Link' using errcode = 'PT401'; end if;
  if not m.active then raise exception 'Zugang deaktiviert' using errcode = 'PT403'; end if;
  return m;
end $$;

create or replace function public.app_check_date(p date, p_label text) returns void
language plpgsql stable as $$
begin
  if p is null then raise exception '% fehlt', p_label using errcode = 'PT400'; end if;
  if p > public.app_today() then raise exception '% liegt in der Zukunft', p_label using errcode = 'PT400'; end if;
end $$;

create or replace function public.app_check_person(p_id bigint) returns void
language plpgsql stable as $$
begin
  if not exists (select 1 from public.persons where id = p_id) then
    raise exception 'Person unbekannt' using errcode = 'PT404';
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

-- ---------------------------------------------------------------------
-- API (für anon freigegeben). Erster Parameter immer p_token.
-- Fehler: PT400 Eingabe, PT401 Link ungültig, PT403 deaktiviert, PT404 unbekannt, PT409 Konflikt.
-- ---------------------------------------------------------------------
create or replace function public.api_state(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  return public.app_state(me);
end $$;

-- Erledigen: Standard heute durch mich; Datum und Person dürfen abweichen (nie in der Zukunft).
-- Dieselbe Erledigung (Bauteil, Person, Tag) wird nur einmal eingetragen, auch wenn der Aufruf doppelt ankommt.
create or replace function public.api_complete(p_token text, p_item_id bigint, p_done_on date default null, p_person_id bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  d date := coalesce(p_done_on, public.app_today());
  who bigint := coalesce(p_person_id, me.id);
begin
  perform public.app_check_date(d, 'Datum');
  perform public.app_check_person(who);
  if not exists (select 1 from public.items where id = p_item_id) then raise exception 'Bauteil unbekannt' using errcode = 'PT404'; end if;
  if not exists (select 1 from public.completions where item_id = p_item_id and person_id = who and done_on = d) then
    insert into public.completions (item_id, person_id, done_on) values (p_item_id, who, d);
  end if;
  update public.items set postponed_until = null where id = p_item_id;   -- Erledigen hebt eine Verschiebung auf
  return public.app_state(me);
end $$;

create or replace function public.api_edit_completion(p_token text, p_id bigint, p_done_on date, p_person_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  perform public.app_check_date(p_done_on, 'Datum');
  perform public.app_check_person(p_person_id);
  update public.completions set done_on = p_done_on, person_id = p_person_id where id = p_id;
  if not found then raise exception 'Erledigung unbekannt' using errcode = 'PT404'; end if;
  return public.app_state(me);
end $$;

-- Rückgängig: letzte Erledigung des Bauteils löschen; die vorherige gilt dann wieder.
create or replace function public.api_undo_completion(p_token text, p_item_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  delete from public.completions where id = (
    select id from public.completions where item_id = p_item_id order by done_on desc, id desc limit 1);
  if not found then raise exception 'Keine Erledigung vorhanden' using errcode = 'PT404'; end if;
  return public.app_state(me);
end $$;

-- Verschieben auf nächste Woche (p_until = Montag der nächsten Woche) bzw. aufheben (p_until = null)
create or replace function public.api_postpone(p_token text, p_item_id bigint, p_until date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  if p_until is null then
    update public.items set postponed_until = null where id = p_item_id;
  else
    if extract(isodow from p_until) <> 1 or p_until <= public.app_today() then
      raise exception 'Verschieben nur auf einen kommenden Montag' using errcode = 'PT400';
    end if;
    update public.items set postponed_until = p_until, postpone_count = postpone_count + 1 where id = p_item_id;
  end if;
  if not found then raise exception 'Bauteil unbekannt' using errcode = 'PT404'; end if;
  return public.app_state(me);
end $$;

-- Bauteil anlegen (p_id null) oder bearbeiten. Turnus darf leer sein. Beim Anlegen optional "zuletzt erledigt am"/"von".
-- Gibt es den Namen im Raum schon (aktiv), lehnt der Index items_room_name_once ab: PT409 statt eines Duplikats.
create or replace function public.api_save_item(p_token text, p_id bigint, p_name text, p_room_id bigint,
                                                p_turnus_n int default null, p_turnus_unit text default null,
                                                p_archived boolean default false,
                                                p_last_done_on date default null, p_last_person_id bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  n text := public.app_clean(p_name, 80);
  new_id bigint;
begin
  if length(n) < 1 then raise exception 'Name fehlt' using errcode = 'PT400'; end if;
  if not exists (select 1 from public.rooms where id = p_room_id) then raise exception 'Raum unbekannt' using errcode = 'PT404'; end if;
  if (p_turnus_n is null) <> (p_turnus_unit is null) or (p_turnus_n is not null and (p_turnus_n < 1 or p_turnus_unit not in ('days','weeks','months'))) then
    raise exception 'Turnus ungültig' using errcode = 'PT400';
  end if;
  if p_id is null then
    insert into public.items (name, room_id, turnus_n, turnus_unit, archived, sort)
    values (n, p_room_id, p_turnus_n, p_turnus_unit, coalesce(p_archived, false), coalesce((select max(sort) + 1 from public.items), 1))
    returning id into new_id;
    if p_last_done_on is not null then
      perform public.app_check_date(p_last_done_on, 'Datum');
      perform public.app_check_person(coalesce(p_last_person_id, me.id));
      insert into public.completions (item_id, person_id, done_on) values (new_id, coalesce(p_last_person_id, me.id), p_last_done_on);
    end if;
  else
    update public.items set name = n, room_id = p_room_id, turnus_n = p_turnus_n, turnus_unit = p_turnus_unit, archived = coalesce(p_archived, archived)
    where id = p_id;
    if not found then raise exception 'Bauteil unbekannt' using errcode = 'PT404'; end if;
  end if;
  return public.app_state(me);
exception when unique_violation then
  raise exception 'Dieses Bauteil gibt es in diesem Raum schon' using errcode = 'PT409';
end $$;

-- Anleitung eines Bauteils speichern; leerer Text entfernt sie. Zeilenumbrüche bleiben erhalten.
create or replace function public.api_save_instructions(p_token text, p_item_id bigint, p_text text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  t text := nullif(btrim(replace(replace(coalesce(p_text, ''), E'\r\n', E'\n'), E'\r', E'\n'), E' \t\n'), '');
begin
  if char_length(t) > 4000 then raise exception 'Anleitung ist zu lang (höchstens 4000 Zeichen)' using errcode = 'PT400'; end if;
  update public.items set instructions = t where id = p_item_id;
  if not found then raise exception 'Bauteil unbekannt' using errcode = 'PT404'; end if;
  return public.app_state(me);
end $$;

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

create or replace function public.api_delete_absence(p_token text, p_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  delete from public.absences where id = p_id;
  return public.app_state(me);
end $$;

-- Einladen: neue Person mit Token. Rückgabe enthält den Token (nur einmal, zum Teilen).
create or replace function public.api_invite(p_token text, p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  n text := public.app_clean(p_name, 60);
  tok text := public.app_new_token();
  new_id bigint;
begin
  if length(n) < 1 then raise exception 'Name fehlt' using errcode = 'PT400'; end if;
  if exists (select 1 from public.persons where lower(name) = lower(n)) then raise exception 'Name bereits vergeben' using errcode = 'PT409'; end if;
  insert into public.persons (token, name, invited_by, sort) values (tok, n, me.id, coalesce((select max(sort) + 1 from public.persons), 1))
  returning id into new_id;
  return jsonb_build_object('id', new_id, 'name', n, 'token', tok);
end $$;

-- Personen verwalten: regenerate (neuer Link, Token zurück), deactivate, activate, rename
create or replace function public.api_person_action(p_token text, p_id bigint, p_action text, p_name text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.persons := public.app_me(p_token);
  tok text;
begin
  perform public.app_check_person(p_id);
  case p_action
    when 'regenerate' then
      tok := public.app_new_token();
      update public.persons set token = tok where id = p_id;
      return jsonb_build_object('id', p_id, 'token', tok);
    when 'deactivate' then
      if p_id = me.id then raise exception 'Sich selbst deaktivieren geht nicht' using errcode = 'PT400'; end if;
      update public.persons set active = false where id = p_id;
    when 'activate' then
      update public.persons set active = true where id = p_id;
    when 'rename' then
      if length(public.app_clean(p_name, 60)) < 1 then raise exception 'Name fehlt' using errcode = 'PT400'; end if;
      update public.persons set name = public.app_clean(p_name, 60) where id = p_id;
    else raise exception 'Unbekannte Aktion' using errcode = 'PT400';
  end case;
  return public.app_state(me);
end $$;

-- Einstellungen: Startmontag (muss ein Montag sein) und Startperson des Wochenwechsels
create or replace function public.api_save_settings(p_token text, p_start_monday date, p_start_person_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.persons := public.app_me(p_token);
begin
  if p_start_monday is null or extract(isodow from p_start_monday) <> 1 then raise exception 'Startdatum muss ein Montag sein' using errcode = 'PT400'; end if;
  perform public.app_check_person(p_start_person_id);
  insert into public.settings (id, start_monday, start_person_id) values (1, p_start_monday, p_start_person_id)
  on conflict (id) do update set start_monday = excluded.start_monday, start_person_id = excluded.start_person_id, updated_at = now();
  -- Ein neuer Startmontag setzt die Festschreibung ab diesem Datum zurück
  delete from public.week_assignments where week_start >= p_start_monday;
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

-- Wachhalten (ohne Token): harmloser Lesezugriff, damit Supabase das Projekt nicht pausiert.
create or replace function public.api_ping() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('ok', true, 'at', now(), 'persons', (select count(*) from public.persons))
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function
  public.api_state(text), public.api_complete(text, bigint, date, bigint), public.api_edit_completion(text, bigint, date, bigint),
  public.api_undo_completion(text, bigint), public.api_postpone(text, bigint, date),
  public.api_save_item(text, bigint, text, bigint, int, text, boolean, date, bigint), public.api_save_room(text, bigint, text, bigint),
  public.api_save_instructions(text, bigint, text), public.api_save_household(text, bigint, text), public.api_copy_item(text, bigint, bigint),
  public.api_save_absence(text, bigint, bigint, date, date, bigint), public.api_delete_absence(text, bigint),
  public.api_invite(text, text), public.api_person_action(text, bigint, text, text), public.api_save_settings(text, date, bigint),
  public.api_freeze_weeks(text, jsonb), public.api_ping()
to anon, authenticated;

-- ---------------------------------------------------------------------
-- Startdaten (nur beim ersten Lauf): Kai, Räume, Bauteile mit Start-Turnus, Einstellungen
-- ---------------------------------------------------------------------
do $$
declare kai bigint; hh bigint; r record; monday date;
begin
  if exists (select 1 from public.persons) then return; end if;
  insert into public.persons (token, name, sort) values (public.app_new_token(), 'Kai', 1) returning id into kai;

  select id into hh from public.households where is_default;   -- Standard-Haushalt, oben im Abschnitt "Stand 3" angelegt
  insert into public.rooms (name, sort, is_whole_home, household_id) values ('Ganze Wohnung', 0, true, hh);
  insert into public.rooms (name, sort, household_id)
  select v.name, v.sort, hh from (values ('Wohnen', 1), ('Schlafzimmer', 2), ('Diele', 3), ('Büro', 4), ('Flur', 5),
                                         ('Badezimmer', 6), ('WC', 7), ('Küche', 8), ('Balkon', 9)) as v(name, sort);

  -- Bauteile mit sinnvollen Start-Turnussen (in der App jederzeit änderbar). Ohne Erledigung gelten sie als sofort fällig.
  for r in select * from (values
      ('Ganze Wohnung', 'Fenster', 3, 'months'), ('Ganze Wohnung', 'Fensterbänke und Fensterrahmen', 4, 'weeks'),
      ('Ganze Wohnung', 'Sockelleisten', 3, 'months'), ('Ganze Wohnung', 'Staubwischen', 1, 'weeks'),
      ('Ganze Wohnung', 'Fronten reinigen', 4, 'weeks'), ('Ganze Wohnung', 'Böden saugen', 1, 'weeks'),
      ('Ganze Wohnung', 'Böden wischen', 2, 'weeks'), ('Ganze Wohnung', 'Türen und Türgriffe', 4, 'weeks'),
      ('Ganze Wohnung', 'Lichtschalter', 4, 'weeks'), ('Ganze Wohnung', 'Heizkörper', 3, 'months'),
      ('Ganze Wohnung', 'Lampen', 3, 'months'), ('Ganze Wohnung', 'Spinnweben an der Decke', 4, 'weeks'),
      ('Wohnen', 'Polster saugen', 4, 'weeks'),
      ('Schlafzimmer', 'Vorhänge waschen', 6, 'months'), ('Schlafzimmer', 'Matratze und Rahmen saugen', 3, 'months'),
      ('Badezimmer', 'Abflüsse reinigen', 4, 'weeks'), ('WC', 'Spiegel', 1, 'weeks'),
      ('Küche', 'Kühlschrank innen', 4, 'weeks'), ('Küche', 'Schränke innen', 6, 'months'),
      ('Küche', 'Mülleimer', 2, 'weeks'), ('Küche', 'Müll runterbringen', 3, 'days'),
      ('Balkon', 'Boden überarbeiten', 3, 'months'), ('Balkon', 'Möbel reinigen', 4, 'weeks')) as v(room, item, n, unit)
  loop
    insert into public.items (room_id, name, turnus_n, turnus_unit, sort)
    values ((select id from public.rooms where name = r.room), r.item, r.n, r.unit, coalesce((select max(sort) + 1 from public.items), 1));
  end loop;

  -- Startmontag = Montag der laufenden Woche, Startperson = Kai
  monday := public.app_today() - (extract(isodow from public.app_today())::int - 1);
  insert into public.settings (id, start_monday, start_person_id) values (1, monday, kai);
end $$;

-- Supabase-Schnittstelle (PostgREST) die neuen Funktionen sofort bekannt machen
notify pgrst, 'reload schema';

-- Kais persönlichen Link abrufen (Token nie ins Repo!):
--   select name, token from public.persons;
--   Link = https://<github-pages-url>/?u=<token>
