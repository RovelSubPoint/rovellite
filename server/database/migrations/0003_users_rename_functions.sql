-- PL/pgSQL bodies are plain text: after 0002 they still say public.profiles / phone.
-- Rewrite the overload signup calls (p_used_invite_code); argument names are unchanged
-- (p_phone stays) so callers need no change.
CREATE OR REPLACE FUNCTION public.sync_profile_with_wallet(p_user_id text, p_email text, p_full_name text, p_role public.user_role DEFAULT 'user'::public.user_role, p_avatar_url text DEFAULT NULL::text, p_phone text DEFAULT NULL::text, p_bio text DEFAULT NULL::text, p_location text DEFAULT NULL::text, p_verified boolean DEFAULT false, p_used_invite_code text DEFAULT NULL::text, p_profile_status public.user_status DEFAULT 'active'::public.user_status, p_invite_code text DEFAULT NULL::text, p_wallet_balance numeric DEFAULT 0, p_wallet_currency text DEFAULT 'NGN'::text, p_wallet_status public.user_status DEFAULT 'active'::public.user_status) RETURNS public.users
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  v_profile public.users;
  v_inviter_id text := null;
begin
  -- Guard: ensure we don't create duplicates
  if exists (select 1 from public.users where user_id = p_user_id) then
    raise exception 'profile already exists for user_id=%', p_user_id;
  end if;

  -- Lookup and STRICTLY validate Inviter ID if a code was provided
  if p_used_invite_code is not null AND p_used_invite_code <> '' then
    select user_id into v_inviter_id
    from public.users
    where invite_code = p_used_invite_code;

    -- Hard Error: If code was passed but no user owns it, block everything
    if v_inviter_id is null then
      raise exception 'The referral code % is invalid.', p_used_invite_code;
    end if;
  end if;

  -- Create the Profile
  insert into public.users (
    user_id, email, full_name, avatar_url, phone_number, bio,
    location, role, verified, referred_by, status, invite_code
  )
  values (
    p_user_id, p_email, p_full_name, p_avatar_url, p_phone, p_bio,
    p_location, p_role, p_verified, v_inviter_id, p_profile_status, p_invite_code
  )
  returning * into v_profile;

  -- Create the Wallet
  insert into public.wallets (user_id, balance, currency, status)
  values (p_user_id, p_wallet_balance, p_wallet_currency, p_wallet_status);

  -- Create the Referral Record
  if v_inviter_id is not null then
    insert into public.referrals (inviter_user_id, referred_user_id)
    values (v_inviter_id, p_user_id);
  end if;

  return v_profile;
end;
$$;
--> statement-breakpoint

-- Dead overloads (already broken before the rename: one never sets invite_code, the
-- other inserts a non-existent referral_lineage column) and a debug helper.
DROP FUNCTION public.sync_profile_with_wallet(text, text, text, public.user_role, text, text, text, text, boolean, text, public.user_status, numeric, text, public.user_status);--> statement-breakpoint
DROP FUNCTION public.sync_profile_with_wallet(text, text, text, public.user_role, text, text, text, text, boolean, text, public.user_status, text, jsonb, numeric, text, public.user_status);--> statement-breakpoint
DROP FUNCTION public.introspect_user_tables();--> statement-breakpoint

NOTIFY pgrst, 'reload schema';
