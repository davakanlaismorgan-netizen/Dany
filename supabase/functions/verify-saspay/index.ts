import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { type CheckoutSessionRow, sessionFromRow } from "../_shared/saspay.ts";
import { handleVerify } from "./handler.ts";

const url = Deno.env.get("SUPABASE_URL")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Client « service » : réservé à activate_plan, à checkout_sessions et au compteur de tentatives.
const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

Deno.serve((req) =>
  handleVerify(req, {
    env: (k) => Deno.env.get(k),
    fetch,
    getUserId: async (authHeader) => {
      const userClient = createClient(url, anonKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      });
      const { data, error } = await userClient.auth.getUser();
      return error || !data.user ? null : data.user.id;
    },
    allowAttempt: async (userId) => {
      const { data, error } = await admin.rpc("register_verify_attempt", { p_user_id: userId, p_max: 10 });
      if (error) throw new Error(error.message);
      return data === true;
    },
    findSession: async (userId, ref) => {
      let q = admin.from("checkout_sessions").select("*").eq("user_id", userId);
      q = ref
        ? q.eq("id", ref)
        : q.eq("status", "pending").gt("created_at", new Date(Date.now() - 48 * 3600_000).toISOString());
      const { data, error } = await q.order("created_at", { ascending: false }).limit(1);
      if (error) throw new Error(error.message);
      return data && data.length > 0 ? sessionFromRow(data[0] as CheckoutSessionRow) : null;
    },
    markPaid: async (sessionId, transactionId) => {
      const { error } = await admin.from("checkout_sessions")
        .update({ status: "paid", transaction_id: transactionId }).eq("id", sessionId);
      return { error: error?.message ?? null };
    },
    activatePlan: async (a) => {
      const { data, error } = await admin.rpc("activate_plan", {
        p_user_id: a.userId,
        p_plan: a.plan,
        p_provider: a.provider,
        p_transaction_id: a.transactionId,
        p_amount: a.amount,
        p_currency: "XOF",
        p_method: a.method,
        p_months: 1,
      });
      return { expiresAt: (data as string | null) ?? null, error: error?.message ?? null };
    },
  })
);
