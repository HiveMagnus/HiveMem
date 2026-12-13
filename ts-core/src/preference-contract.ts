import { z } from "zod";

const key = z.string().min(1).max(160);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const preferenceReconciliation = z.object({
  workspace_id: key, owner: key, lineage: revision, revision,
  supersedes: key.nullable(), pending: revision.nullable(),
  mode: z.enum(["suppress", "restart", "erase"]),
}).strict().refine(r => r.supersedes !== null || r.pending !== null);

export const preferenceMetadata = z.object({
  preference_owner_v1: key, preference_lineage_v1: revision, preference_revision: revision,
  preference_state_v1: z.enum(["confirmed", "tentative", "disputed", "withdrawn"]).optional(),
}).strict();
