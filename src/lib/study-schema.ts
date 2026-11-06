/**
 * Whether the Study Together tables and functions exist
 * (supabase/migrations/20261026000000_study_open_foundation.sql).
 *
 * Keep false until that migration is approved, applied to the independent project and verified
 * (supabase/verification/09). No Study Together screen or service reads this yet; it is the single
 * switch they will check, like the other `*-schema.ts` files.
 * To roll back, set it to false and deploy BEFORE running the rollback SQL.
 */
export const STUDY_TOGETHER_ENABLED = false;
