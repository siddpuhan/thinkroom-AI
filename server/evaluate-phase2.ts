import fs from "node:fs";

const datasetUrl = new URL("./evaluation/phase2-extraction.jsonl", import.meta.url);
const allCases = fs.readFileSync(datasetUrl, "utf8").trim().split("\n").map(line => JSON.parse(line));
const requestedSplit = process.argv.find(value => value.startsWith("--split="))?.split("=")[1] || "locked_evaluation";
const cases = requestedSplit === "all" ? allCases : allCases.filter(item => item.split === requestedSplit);
const categoryCounts = Object.fromEntries([...new Set(cases.map(item => item.category))].map(category => [category, cases.filter(item => item.category === category).length]));

const report: Record<string, unknown> = {
  evaluated_split: requestedSplit,
  dataset_cases: cases.length,
  category_counts: categoryCounts
};
const predictionsPath = process.argv.slice(2).find(value => !value.startsWith("--"));
if (!predictionsPath) {
  report.inference_metrics = "not_computed: pass a provider prediction JSONL file; no predictions are fabricated";
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const predictionRows = fs.readFileSync(predictionsPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
const predictions = new Map(predictionRows.map(value => [value.id, value]));
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
const canonical = (value: unknown) => JSON.stringify(stable(value));
const setF1 = (expected: string[] = [], actual: string[] = []) => {
  const gold = new Set(expected), predicted = new Set(actual);
  const overlap = [...predicted].filter(value => gold.has(value)).length;
  const precision = predicted.size ? overlap / predicted.size : gold.size ? 0 : 1;
  const recall = gold.size ? overlap / gold.size : predicted.size ? 0 : 1;
  return precision + recall ? 2 * precision * recall / (precision + recall) : 0;
};
const targetOf = (event: any) => event.target_task_id || event.target_decision_id || null;

let expectedCount = 0, predictedCount = 0, exactEvents = 0, exactCases = 0;
let targetTotal = 0, targetCorrect = 0, evidenceTotal = 0, evidenceF1 = 0;
let statusTotal = 0, statusCorrect = 0, assigneeTotal = 0, assigneeCorrect = 0;
let deadlineTotal = 0, deadlineCorrect = 0, decisionStateTotal = 0, decisionStateCorrect = 0;
let wrongTargetPredictions = 0, targetedPredictions = 0, duplicateExcess = 0, expectedCreates = 0;
let abstainPredicted = 0, abstainCorrect = 0, abstainExpected = 0;
let confidenceCount = 0, brierSum = 0, logicalCalls = 0, physicalAttempts = 0;
let invalidAccepted = 0, invalidReported = false;

for (const item of cases) {
  const row: any = predictions.get(item.id) || {};
  const actual: any[] = row.events || [];
  const expected: any[] = item.expected_events;
  logicalCalls += Number(row.logical_extraction_calls || 0);
  physicalAttempts += Number(row.physical_provider_attempts || 0);
  if (row.invalid_events_accepted !== undefined) { invalidReported = true; invalidAccepted += Number(row.invalid_events_accepted); }
  expectedCount += expected.length;
  predictedCount += actual.length;
  expectedCreates += expected.filter(event => event.event_type === "create_task").length;
  duplicateExcess += Math.max(0, actual.filter(event => event.event_type === "create_task").length - expected.filter(event => event.event_type === "create_task").length);
  abstainExpected += expected.some(event => event.event_type === "abstain") ? 1 : 0;
  abstainPredicted += actual.some(event => event.event_type === "abstain") ? 1 : 0;
  if (expected.some(event => event.event_type === "abstain") && actual.some(event => event.event_type === "abstain")) abstainCorrect++;

  const expectedSet = new Set(expected.map(canonical));
  const actualSet = new Set(actual.map(canonical));
  exactEvents += [...actualSet].filter(value => expectedSet.has(value)).length;
  if (expectedSet.size === actualSet.size && [...expectedSet].every(value => actualSet.has(value))) exactCases++;

  const allowedTargets = new Set(expected.map(targetOf).filter(Boolean));
  for (const prediction of actual) {
    const target = targetOf(prediction);
    if (target) { targetedPredictions++; if (!allowedTargets.has(target)) wrongTargetPredictions++; }
  }

  const unused = new Set(actual.map((_, index) => index));
  for (const gold of expected) {
    const goldTarget = targetOf(gold);
    let matchIndex = actual.findIndex((prediction, index) => unused.has(index) && prediction.event_type === gold.event_type && (!goldTarget || targetOf(prediction) === goldTarget));
    if (matchIndex < 0) matchIndex = actual.findIndex((prediction, index) => unused.has(index) && prediction.event_type === gold.event_type);
    if (matchIndex < 0) continue;
    unused.delete(matchIndex);
    const prediction = actual[matchIndex];
    if (goldTarget) { targetTotal++; if (targetOf(prediction) === goldTarget) targetCorrect++; }
    evidenceTotal++; evidenceF1 += setF1(gold.evidence_message_ids, prediction.evidence_message_ids);
    if (gold.status !== undefined) { statusTotal++; if (prediction.status === gold.status || prediction.payload?.status === gold.status) statusCorrect++; }
    if (Object.hasOwn(gold, "assignee_user_id")) { assigneeTotal++; if ((prediction.assignee_user_id ?? prediction.payload?.assignee?.user_id ?? null) === gold.assignee_user_id) assigneeCorrect++; }
    if (gold.deadline !== undefined) { deadlineTotal++; if ((prediction.deadline ?? prediction.payload?.deadline?.iso) === gold.deadline) deadlineCorrect++; }
    const goldState = gold.state || gold.replacement_state;
    if (goldState) { decisionStateTotal++; if ((prediction.state || prediction.replacement_state || prediction.payload?.state || prediction.payload?.replacement?.state) === goldState) decisionStateCorrect++; }
    if (typeof prediction.confidence === "number") {
      confidenceCount++;
      const outcome = canonical(prediction) === canonical(gold) ? 1 : 0;
      brierSum += Math.pow(prediction.confidence - outcome, 2);
    }
  }
}

const precision = predictedCount ? exactEvents / predictedCount : 0;
const recall = expectedCount ? exactEvents / expectedCount : 0;
report.inference_metrics = {
  event_precision: precision,
  event_recall: recall,
  event_f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0,
  exact_case_accuracy: cases.length ? exactCases / cases.length : 0,
  target_task_or_decision_accuracy: targetTotal ? targetCorrect / targetTotal : null,
  source_message_set_f1: evidenceTotal ? evidenceF1 / evidenceTotal : null,
  status_transition_accuracy: statusTotal ? statusCorrect / statusTotal : null,
  assignee_exact_match_accuracy: assigneeTotal ? assigneeCorrect / assigneeTotal : null,
  deadline_exact_match_accuracy: deadlineTotal ? deadlineCorrect / deadlineTotal : null,
  decision_lifecycle_accuracy: decisionStateTotal ? decisionStateCorrect / decisionStateTotal : null,
  wrong_target_mutation_rate: targetedPredictions ? wrongTargetPredictions / targetedPredictions : 0,
  duplicate_creation_rate: expectedCreates ? duplicateExcess / expectedCreates : duplicateExcess ? 1 : 0,
  abstention_precision: abstainPredicted ? abstainCorrect / abstainPredicted : 0,
  abstention_coverage: abstainExpected ? abstainCorrect / abstainExpected : null,
  confidence_brier_score: confidenceCount ? brierSum / confidenceCount : null,
  invalid_event_acceptance_count: invalidReported ? invalidAccepted : "not_reported",
  logical_extraction_calls: logicalCalls,
  physical_provider_attempts: physicalAttempts
};
console.log(JSON.stringify(report, null, 2));
