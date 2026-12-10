import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { handleCreate } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Client « service » : réservé à la table checkout_sessions et au compteur de tentatives.
const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

Deno.serve((req) =>
  handleCreate(req, {
    env: (k) => Deno.env.get(k),
    fetch,
    newId: () => crypto.randomUUID(),
    getUser: async (authHeader) => {
      const userClient = createClient(url, anonKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      });
      const { data, error } = await userClient.auth.getUser();
      if (error || !data.user) return null;
      const fullName = data.user.user_metadata?.full_name;
      return {
        id: data.user.id,
        email: data.user.email ?? null,
        fullName: typeof fullName === "string" ? fullName : null,
      };
    },
    allowAttempt: async (userId) => {
      const { data, error } = await admin.rpc("register_verify_attempt", { p_user_id: userId, p_max: 10 });
      if (error) throw new Error(error.message);
      return data === true;
    },
    saveSession: async (s) => {
      const { error } = await admin.from("checkout_sessions").insert({
        id: s.id,
        user_id: s.userId,
        provider: s.provider,
        provider_session_id: s.providerSessionId,
        plan: s.plan,
        amount: s.amount,
        currency: s.currency,
      });
      return { error: error?.message ?? null };
    },
  })
);
