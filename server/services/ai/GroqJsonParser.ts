import { logger } from "../../utils/logger.js";
import { validateExtractionEnvelope, ValidatedExtractionEnvelope } from "./ExtractionContract.js";
import { DeadlineService } from "./DeadlineService.js";

export type GroqPayload = ValidatedExtractionEnvelope;

interface ParseContext {
  timezone: string;
  evidenceTimestamps: Map<string, Date>;
}

function normalizeRelativeDateDeadlines(value: unknown, context?: ParseContext): unknown {
  if (!context || !value || typeof value !== "object") return value;
  const envelope = value as { events?: unknown[] };
  if (!Array.isArray(envelope.events)) return value;
  for (const rawEvent of envelope.events) {
    if (!rawEvent || typeof rawEvent !== "object") continue;
    const event = rawEvent as Record<string, any>;
    if (event.event_type !== "create_task" && event.event_type !== "update_task") continue;
    const deadline = event.payload?.deadline;
    if (!deadline || typeof deadline.source_text !== "string") continue;
    const evidenceId = Array.isArray(event.evidence_message_ids) ? event.evidence_message_ids[0] : null;
    const observedAt = evidenceId ? context.evidenceTimestamps.get(evidenceId) : undefined;
    if (!observedAt) continue;
    const normalized = DeadlineService.normalizeRelativeDateOnly(deadline.source_text, observedAt, context.timezone);
    if (normalized) event.payload.deadline = normalized;
  }
  return value;
}

export class GroqJsonParser {
  /**
   * Cleans up markdown codeblock wrapper syntax and parses response string into JSON.
   */
  static parse(rawResponse: string, context?: ParseContext): GroqPayload {
    let cleaned = rawResponse.trim();

    if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/i, "");
    }
    if (cleaned.endsWith("```")) {
      cleaned = cleaned.replace(/\n?```$/i, "");
    }

    cleaned = cleaned.trim();

    try {
      return validateExtractionEnvelope(normalizeRelativeDateDeadlines(JSON.parse(cleaned), context));
    } catch (err: any) {
      const issueCount = Array.isArray(err?.issues) ? err.issues.length : 0;
      const safeReason = issueCount > 0
        ? `response envelope failed schema validation (${issueCount} issue${issueCount === 1 ? "" : "s"})`
        : "response body was not valid JSON";
      logger.error("GROQ-PARSER", `Provider output rejected: ${safeReason}`);
      throw new Error(`Failed to parse Groq response: ${safeReason}`);
    }
  }
}
