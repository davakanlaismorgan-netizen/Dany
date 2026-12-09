-- Annule 20261209090000_saspay_checkout.sql. Les paiements déjà enregistrés (table payments) sont conservés.
drop table if exists public.checkout_sessions;
