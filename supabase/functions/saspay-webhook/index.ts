import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { type CheckoutSessionRow, sessionFromRow } from "../_shared/saspay.ts";
import { handleWebhook } from "./handler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

// Cette fonction est publique (verify_jwt = false dans config.toml) : SasPay ne peut pas envoyer
// de jeton Supabase. Elle est protégée par la signature X-Webhook-Signature vérifiée dans le code.
Deno.serve((req) =>
  handleWebhook(req, {
    env: (k) => Deno.env.get(k),
    fetch,
    findByTransaction: async (provider, transactionId) => {
      const { data, error } = await admin.from("checkout_sessions").select("*")
        .eq("provider", provider).eq("transaction_id", transactionId).limit(1);
      if (error) throw new Error(error.message);
      return data && data.length > 0 ? sessionFromRow(data[0] as CheckoutSessionRow) : null;
    },
    listPending: async (provider, limit) => {
      const { data, error } = await admin.from("checkout_sessions").select("*")
        .eq("provider", provider).eq("status", "pending")
        .gt("created_at", new Date(Date.now() - 24 * 3600_000).toISOString())
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw new Error(error.message);
      return ((data ?? []) as CheckoutSessionRow[]).map(sessionFromRow);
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
