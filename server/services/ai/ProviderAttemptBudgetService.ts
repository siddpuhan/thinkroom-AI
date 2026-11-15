import { createHash } from "node:crypto";

export const MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST = 12;

export function logicalBurstKey(roomId: string, messageIds: string[]): string {
  const canonicalIds = [...new Set(messageIds)].sort();
  return createHash("sha256").update(`${roomId}:${canonicalIds.join(",")}`).digest("hex");
}

export class ProviderAttemptBudgetService {
  static async reserveAttempt(
    db: any,
    roomId: string,
    burstKey: string,
    model: string
  ): Promise<{ allowed: boolean; attempt: number }> {
    const result = await db.query(
      `INSERT INTO ai_provider_attempt_budgets
         (room_id, burst_key, attempts, max_attempts, last_model, last_attempt_at)
       VALUES ($1, $2, 1, $3, $4, NOW())
       ON CONFLICT (room_id, burst_key)
       DO UPDATE SET attempts = ai_provider_attempt_budgets.attempts + 1,
                     last_model = EXCLUDED.last_model,
                     last_attempt_at = NOW(),
                     updated_at = NOW()
       WHERE ai_provider_attempt_budgets.attempts < ai_provider_attempt_budgets.max_attempts
       RETURNING attempts`,
      [roomId, burstKey, MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST, model]
    );
    if (!result.rows[0]) return { allowed: false, attempt: MAX_PHYSICAL_PROVIDER_ATTEMPTS_PER_LOGICAL_BURST };
    return { allowed: true, attempt: Number(result.rows[0].attempts) };
  }
}
