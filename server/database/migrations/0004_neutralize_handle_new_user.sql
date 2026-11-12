-- handle_new_user() is a Supabase Auth leftover (the app uses Firebase). It still fires
-- from the on_auth_user_created trigger on auth.users and inserted into public.profiles,
-- which no longer exists. The trigger is owned by supabase_auth_admin, so our migration
-- role can't drop it; make the function a no-op instead.
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
begin
  return new;
end;
$$;
