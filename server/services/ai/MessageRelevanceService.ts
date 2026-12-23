export type MessageRelevanceClassification = "relevant" | "ambiguous" | "ordinary";

export interface RelevanceMessage {
  id: string;
  text: string;
  sender_name?: string;
}

export interface MessageRelevanceResult {
  classification: MessageRelevanceClassification;
  score: number;
  reasons: string[];
  relevantMessageIds: string[];
  ambiguousMessageIds: string[];
  ordinaryMessageIds: string[];
}

interface SingleMessageResult {
  classification: MessageRelevanceClassification;
  score: number;
  reasons: string[];
  carriesContext: boolean;
}

const ACTION_PATTERN = /\b(assign|prepare|finish|complete|fix|implement|update|review|create|submit|send|handle|check|write|build|deploy|test|schedule|book|coordinate|organize|organise|lead|host|conduct|document|migrate|optimi[sz]e|investigate|resolve|verify|approve|backup|rotate|push|set\s*up|look\s+into|take\s+care|do\s+it|work\s+on)(?:s|ed|ing)?\b/i;
const REQUEST_PATTERN = /\b(please|can you|could you|would you|will you|can someone|we need(?: someone)? to|need(?:s)? to|should|must|have to|has to|make sure|remember to|don't forget to)\b/i;
const COMMITMENT_PATTERN = /\b(i['’]?ll|i will|i['’]?m going to|i am going to|let me|i can|i['’]?m handling|i am handling|i['’]?ll take care|i will take care)\b/i;
const DECISION_PATTERN = /\b(we(?:'ve| have)? decided|we agreed|we finalized|we finalised|we (?:chose|selected|went with)|let['’]?s (?:use|go with|proceed with|choose|select|switch to)|(?:will|shall) use|instead of|it is|option\s+[a-z0-9]+)\b/i;
const CORRECTION_PATTERN = /\b(actually|instead|rather|change that|make that|scratch that|on second thought)\b/i;
const TIME_PATTERN = /\b(today|tomorrow|tonight|eod|end of day|asap|next week|this week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekly|daily|by\s+\w+|before\s+\w+|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i;
const MEETING_PATTERN = /\b(meeting|meet|sync|standup|call|demo|review session|appointment)\b/i;
const TECH_PATTERN = /\b(api|authentication|auth|frontend|backend|database|postgres(?:ql)?|mongo(?:db)?|redis|react|next\.?(?:js)?|typescript|javascript|server|client|deployment|vercel|module|integration|unit tests?|tests?|query|queries|endpoint|latency|memory leak|session|cookie|css|safari|github actions|pipeline|architecture|schema|migration|repository|repo|pull request|pr|release|production|staging|security|scope|token|cache|socket\.?(?:io)?|hydration|component|package|dependencies|eslint|tailwind|workflow|readme)\b/i;
const STATUS_PATTERN = /\b(is|are|was|were|has been|have been|is now|are now)?\s*(ready|complete|completed|done|blocked|failing|failed|broken|resolved|fixed|shipped|deployed|delayed|postponed|approved|rejected|at risk|on track)\b/i;
const PROBLEM_PATTERN = /\b(error|bug|issue|failure|failing|broken|blocked|risk|leak|latency|timeout|mismatch|double login|not working|isn['’]?t working|won['’]?t work|crash|limitation)\b/i;
const REQUIREMENT_PATTERN = /\b(must|shall|required to|needs? to|should)\b/i;
const GENERIC_DISCUSSION_PATTERN = /\b(let['’]?s discuss|we should change something|i think that['’]?s better|what do you think|maybe|perhaps|could be better)\b/i;
const CONTEXT_REPLY_PATTERN = /^(?:okay|ok|sure|yes|yep|agreed|sounds good|got it|that works)(?:[.!\s]*)$/i;
const CONTEXT_SELECTION_PATTERN = /\b(that['’]?s|choose|use|go with)?\s*option\s+[a-z0-9]+\b/i;
const CONTEXT_ACTION_PATTERN = /\b(let['’]?s do (?:that|this|it)(?: then)?|can we (?:move|reschedule|push|shift) (?:this|that|it)|(?:previous|current|that|this) approach (?:isn['’]?t|is not|doesn['’]?t|won['’]?t) working|won['’]?t work because|don['’]?t deploy|do not deploy|cancel (?:that|it|the)|hold off(?: on)? (?:that|it|the))\b/i;
const CONTEXT_COMPLETION_PATTERN = /^(?:done|finished|completed|handled|fixed|deployed|shipped)(?:[.!\s]*)$/i;
const GREETING_PATTERN = /^(?:hey|hi|hello|good\s+(?:morning|afternoon|evening)|howdy)(?:[!,.\s].*)?$/i;
const THANKS_PATTERN = /^(?:ok(?:ay)?[,!\s]*)?(?:thanks|thank you|thx)(?:[!,.\s].*)?$/i;
const LAUGHTER_PATTERN = /^(?:ha(?:ha)+|lol|lmao|rofl|😂+)(?:[!,.\s].*)?$/i;
const SOCIAL_PATTERN = /^(?:how are you|how was your day|what['’]?s up|see you(?:\s+tomorrow)?|have a (?:good|great|nice) day|good night)(?:[?!.\s]*)$/i;

function clampScore(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export class MessageRelevanceService {
  static classifyBurst(
    messages: RelevanceMessage[],
    historicalContext: RelevanceMessage[] = []
  ): MessageRelevanceResult {
    let contextDistance = Number.POSITIVE_INFINITY;

    for (const message of historicalContext.slice(-20)) {
      const result = this.classifySingle(message.text || "", contextDistance <= 20);
      contextDistance = result.carriesContext ? 0 : contextDistance + 1;
    }

    const relevantMessageIds: string[] = [];
    const ambiguousMessageIds: string[] = [];
    const ordinaryMessageIds: string[] = [];
    const reasons: string[] = [];
    let maximumScore = 0;

    for (const message of messages) {
      const result = this.classifySingle(message.text || "", contextDistance <= 20);
      maximumScore = Math.max(maximumScore, result.score);
      reasons.push(...result.reasons);

      if (result.classification === "relevant") {
        relevantMessageIds.push(message.id);
      } else if (result.classification === "ambiguous") {
        ambiguousMessageIds.push(message.id);
      } else {
        ordinaryMessageIds.push(message.id);
      }

      contextDistance = result.carriesContext ? 0 : contextDistance + 1;
    }

    const classification: MessageRelevanceClassification = relevantMessageIds.length > 0
      ? "relevant"
      : ambiguousMessageIds.length > 0
        ? "ambiguous"
        : "ordinary";

    return {
      classification,
      score: maximumScore,
      reasons: unique(reasons),
      relevantMessageIds,
      ambiguousMessageIds,
      ordinaryMessageIds
    };
  }

  private static classifySingle(rawText: string, hasRelevantContext: boolean): SingleMessageResult {
    const text = rawText.trim();
    if (!text) {
      return { classification: "ordinary", score: 0, reasons: ["empty"], carriesContext: false };
    }

    let score = 0;
    const reasons: string[] = [];
    let strongPositive = false;

    const hasAction = ACTION_PATTERN.test(text);
    const hasTech = TECH_PATTERN.test(text);
    const hasTime = TIME_PATTERN.test(text);
    const hasMeeting = MEETING_PATTERN.test(text);

    if (REQUEST_PATTERN.test(text)) {
      score += hasAction || hasTech ? 0.55 : 0.28;
      reasons.push("request-or-requirement");
      strongPositive ||= hasAction || hasTech;
    }

    if (COMMITMENT_PATTERN.test(text)) {
      score += 0.6;
      reasons.push("commitment");
      strongPositive = true;
    }

    if (DECISION_PATTERN.test(text)) {
      score += 0.65;
      reasons.push("decision");
      strongPositive = true;
    }

    if (/^[\s"'“”]*(?:please\s+)?(?:[a-z][\w-]+[,\s]+)?(?:prepare|finish|complete|fix|implement|update|review|create|submit|send|handle|check|write|build|deploy|test|schedule|book|coordinate|document|migrate|verify|backup|push|call)\b/i.test(text)) {
      score += 0.55;
      reasons.push("directive-structure");
      strongPositive = true;
    }

    if (hasAction) {
      score += 0.14;
      reasons.push("action-language");
    }

    if (hasTime) {
      score += 0.14;
      reasons.push("time-or-deadline");
    }

    if (hasAction && hasTime) {
      score += 0.4;
      reasons.push("time-bound-action");
      strongPositive = true;
    }

    if (hasMeeting && hasTime) {
      score += 0.52;
      reasons.push("scheduled-event");
      strongPositive = true;
    }

    if (hasTech) {
      score += 0.2;
      reasons.push("project-or-technical-subject");
    }

    if ((STATUS_PATTERN.test(text) || PROBLEM_PATTERN.test(text)) && (hasTech || /\b(project|release|integration|payment|feature|work)\b/i.test(text))) {
      score += 0.55;
      reasons.push("project-status-or-problem");
      strongPositive = true;
    }

    if (REQUIREMENT_PATTERN.test(text) && hasTech) {
      score += 0.4;
      reasons.push("technical-requirement");
      strongPositive = true;
    }

    if (GENERIC_DISCUSSION_PATTERN.test(text)) {
      score = Math.max(score, 0.4);
      reasons.push("open-ended-discussion");
    }

    const isContextReply = CONTEXT_REPLY_PATTERN.test(text);
    const isContextCorrection = CORRECTION_PATTERN.test(text) && (hasTime || text.split(/\s+/).length <= 6);
    const isContextSelection = CONTEXT_SELECTION_PATTERN.test(text);
    const isContextAction = CONTEXT_ACTION_PATTERN.test(text);
    const isContextCompletion = CONTEXT_COMPLETION_PATTERN.test(text);

    if (hasRelevantContext && (isContextReply || isContextCorrection || isContextSelection || isContextAction || isContextCompletion)) {
      score = Math.max(score + 0.3, 0.72);
      reasons.push("inherits-recent-context");
      strongPositive = true;
    } else if (isContextCorrection || isContextSelection || isContextAction || isContextCompletion) {
      score = Math.max(score, 0.42);
      reasons.push("context-dependent-change");
    }

    const negativeOnly = GREETING_PATTERN.test(text) || THANKS_PATTERN.test(text) ||
      LAUGHTER_PATTERN.test(text) || SOCIAL_PATTERN.test(text) || isContextReply;

    if (negativeOnly && !strongPositive) {
      score = Math.min(score, hasRelevantContext ? 0.45 : 0.12);
      reasons.push("ordinary-conversation");
    }

    score = clampScore(score);
    const classification: MessageRelevanceClassification = score >= 0.65
      ? "relevant"
      : score >= 0.3
        ? "ambiguous"
        : "ordinary";

    return {
      classification,
      score,
      reasons: unique(reasons.length > 0 ? reasons : ["no-organizational-signal"]),
      carriesContext: strongPositive || classification === "relevant"
    };
  }
}
