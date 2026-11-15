import { z } from "zod";

export const EXTRACTION_SCHEMA_VERSION = "2.0" as const;

const uuid = z.string().uuid();
const confidence = z.number().min(0).max(1);
const evidenceMessageIds = z.array(uuid).min(1).max(20).refine(
  values => new Set(values).size === values.length,
  "Evidence message IDs must be unique"
);

const deadlineSchema = z.object({
  iso: z.string().datetime({ offset: true }),
  precision: z.enum(["date", "datetime"]),
  timezone: z.string().trim().min(1).max(100),
  source_text: z.string().trim().min(1).max(200)
}).strict();

const assigneeSchema = z.object({
  user_id: uuid,
  display_name: z.string().trim().min(1).max(200)
}).strict();

const fieldConfidenceSchema = z.object({
  title: confidence.optional(),
  assignee: confidence.optional(),
  deadline: confidence.optional(),
  priority: confidence.optional(),
  status: confidence.optional()
}).strict();

const eventBase = {
  schema_version: z.literal(EXTRACTION_SCHEMA_VERSION),
  confidence,
  evidence_message_ids: evidenceMessageIds
};

export const taskStatusSchema = z.enum(["pending", "in_progress", "blocked", "completed", "cancelled"]);
export const taskPrioritySchema = z.enum(["low", "medium", "high", "urgent"]);

const createTaskPayload = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(4000).nullable().optional(),
  assignee: assigneeSchema.nullable().optional(),
  deadline: deadlineSchema.nullable().optional(),
  priority: taskPrioritySchema.optional(),
  initial_status: z.enum(["pending", "in_progress"]),
  field_confidence: fieldConfidenceSchema.optional()
}).strict();

const updateTaskPayload = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  assignee: assigneeSchema.nullable().optional(),
  deadline: deadlineSchema.nullable().optional(),
  priority: taskPrioritySchema.optional(),
  // Reopening is intentionally narrower than the general status lifecycle:
  // only an existing completed task may consume these values via update_task.
  status: z.enum(["pending", "in_progress"]).optional(),
  field_confidence: fieldConfidenceSchema.optional()
}).strict().refine(value => Object.keys(value).some(key => key !== "field_confidence"), {
  message: "Task update must contain at least one changed field"
});

const decisionStateSchema = z.enum(["proposed", "confirmed", "rejected"]);
const createDecisionPayload = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().min(1).max(8000),
  state: decisionStateSchema
}).strict();

export const extractionEventSchema = z.discriminatedUnion("event_type", [
  z.object({ ...eventBase, event_type: z.literal("create_task"), payload: createTaskPayload }).strict(),
  z.object({ ...eventBase, event_type: z.literal("update_task"), target_task_id: uuid, payload: updateTaskPayload }).strict(),
  z.object({
    ...eventBase,
    event_type: z.literal("change_task_status"),
    target_task_id: uuid,
    payload: z.object({ status: taskStatusSchema, reason: z.string().trim().max(1000).nullable().optional() }).strict()
  }).strict(),
  z.object({ ...eventBase, event_type: z.literal("create_decision"), payload: createDecisionPayload }).strict(),
  z.object({
    ...eventBase,
    event_type: z.literal("update_decision"),
    target_decision_id: uuid,
    payload: z.object({
      title: z.string().trim().min(1).max(300).optional(),
      description: z.string().trim().min(1).max(8000).optional(),
      state: decisionStateSchema.optional()
    }).strict().refine(value => Object.keys(value).length > 0, "Decision update cannot be empty")
  }).strict(),
  z.object({
    ...eventBase,
    event_type: z.literal("supersede_decision"),
    target_decision_id: uuid,
    payload: z.object({ replacement: createDecisionPayload.extend({ state: z.literal("confirmed") }) }).strict()
  }).strict(),
  z.object({
    ...eventBase,
    event_type: z.literal("abstain"),
    payload: z.object({
      reason: z.enum(["ambiguous_target", "insufficient_evidence", "unresolved_assignee", "unresolved_deadline", "not_actionable", "other"]),
      detail: z.string().trim().min(1).max(1000)
    }).strict()
  }).strict(),
  // Compatibility events preserve the existing notes/documents surfaces. A
  // Decision is deliberately forbidden here; decisions use lifecycle events.
  z.object({
    ...eventBase,
    event_type: z.literal("create_note"),
    payload: z.object({
      type: z.enum(["Observation", "Insight", "Reminder", "Resource", "Architecture", "Conclusion", "Risk", "Idea"]),
      content: z.string().trim().min(1).max(8000)
    }).strict()
  }).strict(),
  z.object({
    ...eventBase,
    event_type: z.literal("upsert_document"),
    payload: z.object({
      type: z.enum(["Meeting Summary", "Catch Up Summary", "Architecture", "Brainstorm", "Research", "Requirements", "Sprint Summary", "Design Notes", "General Documentation"]),
      title: z.string().trim().min(1).max(300),
      content: z.string().trim().min(1).max(20000)
    }).strict()
  }).strict()
]);

export type ExtractionEvent = z.infer<typeof extractionEventSchema>;
export type DeadlineValue = z.infer<typeof deadlineSchema>;

const rawEnvelopeSchema = z.object({
  schema_version: z.literal(EXTRACTION_SCHEMA_VERSION),
  events: z.array(z.unknown()).max(100),
  summary: z.string().trim().max(4000).optional(),
  summary_confidence: confidence.optional()
}).strict();

export interface InvalidExtractionEvent {
  index: number;
  event_type: string;
  issues: string[];
  validation_issues: Array<{
    code: string;
    path: string;
    expected: string;
    received_type: string;
    message: string;
  }>;
  raw: unknown;
}

export interface ValidatedExtractionEnvelope {
  schema_version: typeof EXTRACTION_SCHEMA_VERSION;
  events: ExtractionEvent[];
  invalid_events: InvalidExtractionEvent[];
  summary?: string;
  summary_confidence?: number;
}

export function validateExtractionEnvelope(value: unknown): ValidatedExtractionEnvelope {
  const envelope = rawEnvelopeSchema.parse(value);
  const events: ExtractionEvent[] = [];
  const invalidEvents: InvalidExtractionEvent[] = [];

  envelope.events.forEach((raw, index) => {
    const result = extractionEventSchema.safeParse(raw);
    if (result.success) {
      events.push(result.data);
      return;
    }
    const rawRecord = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const validationIssues = result.error.issues.map(issue => {
      const path = issue.path.join(".") || "event";
      const received = issue.path.reduce<unknown>((current, segment) => {
        if (!current || typeof current !== "object") return undefined;
        if (typeof segment === "symbol") return undefined;
        return (current as Record<string | number, unknown>)[segment];
      }, raw);
      const issueRecord = issue as unknown as Record<string, unknown>;
      const allowedValues = Array.isArray(issueRecord.values) ? issueRecord.values : null;
      const expected = allowedValues
        ? allowedValues.map(item => JSON.stringify(item)).join(" | ")
        : typeof issueRecord.expected === "string"
          ? issueRecord.expected
          : issue.code === "too_big" && issueRecord.maximum !== undefined
            ? `${String(issueRecord.origin || "value")} <= ${String(issueRecord.maximum)}`
            : issue.code === "too_small" && issueRecord.minimum !== undefined
              ? `${String(issueRecord.origin || "value")} >= ${String(issueRecord.minimum)}`
              : issue.code === "invalid_format" && typeof issueRecord.format === "string"
                ? issueRecord.format
          : issue.code === "unrecognized_keys"
            ? "no additional properties"
            : "valid schema value";
      const receivedType = received === undefined
        ? "missing"
        : received === null
          ? "null"
          : Array.isArray(received)
            ? "array"
            : typeof received;
      return {
        code: issue.code,
        path,
        expected,
        received_type: receivedType,
        message: issue.message
      };
    });
    invalidEvents.push({
      index,
      event_type: typeof rawRecord.event_type === "string" ? rawRecord.event_type : "unknown",
      issues: result.error.issues.map(issue => `${issue.path.join(".") || "event"}: ${issue.message}`),
      validation_issues: validationIssues,
      raw
    });
  });

  return {
    schema_version: envelope.schema_version,
    events,
    invalid_events: invalidEvents,
    summary: envelope.summary,
    summary_confidence: envelope.summary_confidence
  };
}
