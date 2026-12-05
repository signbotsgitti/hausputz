-- =====================================================================
-- Hausputz – Datenbank-Update von Stand 1 auf Stand 2 (2026-12-05, App 1.1.0)
-- Komplett im Supabase SQL-Editor ausführen. Mehrfach ausführbar; Daten, Personen und Links bleiben erhalten.
-- Inhalt: Anleitung je Bauteil, Sperre gegen doppelte Bauteile (vorhandene Duplikate werden zusammengeführt).
-- Gleichwertig zum erneuten Ausführen von 2026-12-03-schema.sql; test/api.test.mjs prüft, dass beide Wege
-- zum selben Ergebnis führen.
-- =====================================================================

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

-- Gesamter Stand als JSON (die App rechnet Fälligkeit und Zuständigkeit selbst, siehe public/lib/logic.js)
create or replace function public.app_state(me public.persons) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'schema', 2,   -- Stand der Datenbank; die App blendet Funktionen danach ein
    'today', public.app_today(),
    'me', jsonb_build_object('id', me.id, 'name', me.name),
    'persons', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'active', p.active, 'sort', p.sort) order by p.sort, p.id)
                         from public.persons p), '[]'::jsonb),
    'rooms', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'sort', r.sort, 'is_whole_home', r.is_whole_home) order by r.is_whole_home desc, r.sort, r.id)
                       from public.rooms r), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'room_id', i.room_id,
                         'turnus', case when i.turnus_n is null then null else jsonb_build_object('n', i.turnus_n, 'unit', i.turnus_unit) end,
                         'archived', i.archived, 'postponed_until', i.postponed_until, 'postpone_count', i.postpone_count, 'sort', i.sort,
                         'instructions', i.instructions)
                         order by i.sort, i.id) from public.items i), '[]'::jsonb),
    'completions', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'item_id', c.item_id, 'person_id', c.person_id, 'done_on', c.done_on, 'created_at', c.created_at)
                             order by c.done_on, c.id) from public.completions c), '[]'::jsonb),
    'absences', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'person_id', a.person_id, 'from_date', a.from_date, 'to_date', a.to_date)
                          order by a.from_date, a.id) from public.absences a), '[]'::jsonb),
    'settings', (select jsonb_build_object('start_monday', s.start_monday, 'start_person_id', s.start_person_id) from public.settings s where s.id = 1),
    'frozen', coalesce((select jsonb_object_agg(w.week_start, w.person_id) from public.week_assignments w), '{}'::jsonb)
  )
$$;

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

-- Rechte wie bei allen api_*-Funktionen: nur über die Supabase-Schnittstelle aufrufbar
revoke execute on function public.api_save_instructions(text, bigint, text) from public, anon, authenticated;
grant execute on function public.api_save_instructions(text, bigint, text) to anon, authenticated;

-- Supabase-Schnittstelle (PostgREST) die neuen Funktionen sofort bekannt machen
notify pgrst, 'reload schema';
