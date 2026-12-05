-- Shared bracket signup, PIN login, and per-matchup prediction storage.
-- This adds only tournament_* objects to the existing Supabase project.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.tournament_players (
  id uuid primary key default gen_random_uuid(),
  display_name text not null check (char_length(btrim(display_name)) between 1 and 40),
  normalized_name text not null unique,
  pin_hash text not null,
  failed_pin_attempts integer not null default 0 check (failed_pin_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.tournament_votes (
  id uuid primary key default gen_random_uuid(),
  voter_id uuid not null references public.tournament_players(id) on delete cascade,
  matchup_key text not null,
  player_a_id uuid not null references public.tournament_players(id) on delete cascade,
  player_b_id uuid not null references public.tournament_players(id) on delete cascade,
  winner_id uuid not null references public.tournament_players(id) on delete cascade,
  is_public boolean not null default true,
  updated_at timestamptz not null default now(),
  constraint tournament_votes_distinct_players check (player_a_id <> player_b_id),
  constraint tournament_votes_valid_winner check (winner_id = player_a_id or winner_id = player_b_id),
  constraint tournament_votes_not_self check (voter_id <> player_a_id and voter_id <> player_b_id),
  constraint tournament_votes_key_order check (matchup_key = least(player_a_id, player_b_id)::text || ':' || greatest(player_a_id, player_b_id)::text),
  constraint tournament_votes_one_per_pair unique (voter_id, matchup_key)
);

create index if not exists tournament_votes_matchup_idx on public.tournament_votes(matchup_key);
create index if not exists tournament_votes_winner_idx on public.tournament_votes(winner_id);

alter table public.tournament_players enable row level security;
alter table public.tournament_votes enable row level security;
revoke all on public.tournament_players, public.tournament_votes from public, anon, authenticated;
grant all on public.tournament_players, public.tournament_votes to service_role;

create or replace function public._verify_tournament_pin(p_name text, p_pin text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_normalized text;
  v_player public.tournament_players%rowtype;
begin
  v_normalized := lower(regexp_replace(btrim(p_name), '\s+', ' ', 'g'));
  select * into v_player
    from public.tournament_players
    where normalized_name = v_normalized
    for update;
  if not found then return null; end if;
  if v_player.locked_until is not null and v_player.locked_until > clock_timestamp() then return null; end if;

  if extensions.crypt(p_pin, v_player.pin_hash) = v_player.pin_hash then
    update public.tournament_players set failed_pin_attempts = 0, locked_until = null where id = v_player.id;
    return v_player.id;
  end if;

  update public.tournament_players
    set failed_pin_attempts = case when locked_until is not null and locked_until <= clock_timestamp() then 1 else failed_pin_attempts + 1 end,
        locked_until = case when (case when locked_until is not null and locked_until <= clock_timestamp() then 1 else failed_pin_attempts + 1 end) >= 5
          then clock_timestamp() + interval '15 minutes' else null end
    where id = v_player.id;
  return null;
end;
$$;
revoke all on function public._verify_tournament_pin(text, text) from public, anon, authenticated;

create or replace function public.register_tournament_player(p_name text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_normalized text;
  v_id uuid;
begin
  v_name := regexp_replace(btrim(normalize(p_name, NFKC)), '\s+', ' ', 'g');
  v_normalized := lower(v_name);
  if char_length(v_name) not between 1 and 40 or p_pin !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'error', 'Enter a gamer name and a four-digit PIN.');
  end if;
  insert into public.tournament_players(display_name, normalized_name, pin_hash)
    values (v_name, v_normalized, extensions.crypt(p_pin, extensions.gen_salt('bf', 10)))
    on conflict (normalized_name) do nothing
    returning id into v_id;
  if v_id is null then return jsonb_build_object('ok', false, 'exists', true); end if;
  return jsonb_build_object('ok', true, 'player_id', v_id, 'name', v_name, 'votes', '[]'::jsonb);
end;
$$;

create or replace function public.login_tournament_player(p_name text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text;
  v_votes jsonb;
begin
  if p_name is null or char_length(btrim(p_name)) > 40 or p_pin !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'error', 'That gamer name and PIN did not match.');
  end if;
  v_id := public._verify_tournament_pin(p_name, p_pin);
  if v_id is null then return jsonb_build_object('ok', false, 'error', 'That gamer name and PIN did not match, or the account is temporarily locked.'); end if;
  select display_name into v_name from public.tournament_players where id = v_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'matchup_key', matchup_key, 'player_a_id', player_a_id, 'player_b_id', player_b_id,
    'winner_id', winner_id, 'is_public', is_public
  )), '[]'::jsonb) into v_votes from public.tournament_votes where voter_id = v_id;
  return jsonb_build_object('ok', true, 'player_id', v_id, 'name', v_name, 'votes', v_votes);
end;
$$;

create or replace function public.save_tournament_votes(p_name text, p_pin text, p_votes jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_voter uuid;
  v_vote record;
  v_saved integer := 0;
  v_count integer;
begin
  v_voter := public._verify_tournament_pin(p_name, p_pin);
  if v_voter is null then raise exception 'That gamer name and PIN did not match, or the account is temporarily locked.'; end if;
  if jsonb_typeof(p_votes) <> 'array' or jsonb_array_length(p_votes) > 1000 then raise exception 'Invalid prediction list.'; end if;

  for v_vote in select * from jsonb_to_recordset(p_votes) as x(
    matchup_key text, player_a_id uuid, player_b_id uuid, winner_id uuid, is_public boolean
  ) loop
    if v_vote.player_a_id = v_vote.player_b_id
      or v_vote.winner_id not in (v_vote.player_a_id, v_vote.player_b_id)
      or v_vote.is_public is null
      or v_vote.matchup_key <> least(v_vote.player_a_id, v_vote.player_b_id)::text || ':' || greatest(v_vote.player_a_id, v_vote.player_b_id)::text
      or v_voter in (v_vote.player_a_id, v_vote.player_b_id)
      or not exists (select 1 from public.tournament_players where id = v_vote.player_a_id)
      or not exists (select 1 from public.tournament_players where id = v_vote.player_b_id)
    then raise exception 'Invalid prediction.'; end if;

    insert into public.tournament_votes(voter_id, matchup_key, player_a_id, player_b_id, winner_id, is_public, updated_at)
      values (v_voter, v_vote.matchup_key, v_vote.player_a_id, v_vote.player_b_id, v_vote.winner_id, v_vote.is_public, clock_timestamp())
      on conflict (voter_id, matchup_key) do update set
        player_a_id = excluded.player_a_id,
        player_b_id = excluded.player_b_id,
        winner_id = excluded.winner_id,
        is_public = excluded.is_public,
        updated_at = excluded.updated_at;
    v_saved := v_saved + 1;
  end loop;
  return jsonb_build_object('ok', true, 'saved', v_saved);
end;
$$;

create or replace function public.get_tournament_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'players', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name) order by p.created_at, p.display_name)
      from public.tournament_players p
    ), '[]'::jsonb),
    'votes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'matchup_key', v.matchup_key,
        'player_a_id', v.player_a_id,
        'player_b_id', v.player_b_id,
        'winner_id', v.winner_id,
        'is_public', v.is_public,
        'voter_name', case when v.is_public then p.display_name else null end
      ) order by v.updated_at)
      from public.tournament_votes v join public.tournament_players p on p.id = v.voter_id
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.register_tournament_player(text, text) from public;
revoke all on function public.login_tournament_player(text, text) from public;
revoke all on function public.save_tournament_votes(text, text, jsonb) from public;
revoke all on function public.get_tournament_snapshot() from public;
grant execute on function public.register_tournament_player(text, text) to anon, authenticated;
grant execute on function public.login_tournament_player(text, text) to anon, authenticated;
grant execute on function public.save_tournament_votes(text, text, jsonb) to anon, authenticated;
grant execute on function public.get_tournament_snapshot() to anon, authenticated;
