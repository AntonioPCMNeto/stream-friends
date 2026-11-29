-- Lets the signaling server tell a server channel apart from an ad-hoc guest
-- room, so it can keep a channel's live chat for the server's members (see
-- server.js canUseChat). RLS hides channels from non-members, hence security
-- definer; it answers yes or no and exposes nothing else.
create or replace function public.is_server_channel(target_channel_id text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (select 1 from channels where id = target_channel_id);
$function$;

revoke all on function public.is_server_channel(text) from public;
grant execute on function public.is_server_channel(text) to anon, authenticated;
