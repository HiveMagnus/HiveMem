import { createHash } from "node:crypto";

export const LINKED_OPERATOR_PREFIX = "oathweave-";
export const LINKED_OPERATOR_CREDENTIAL = "oathweave-user";

export function linkedOperatorId(identity: { issuer: string; subject: string }): string {
  const digest = createHash("sha256").update(JSON.stringify([identity.issuer, identity.subject])).digest("hex");
  return LINKED_OPERATOR_PREFIX + digest.slice(0, 22);
}
