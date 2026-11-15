import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MessageRelevanceService, RelevanceMessage } from "./services/ai/MessageRelevanceService.js";
import { withGroqRetry } from "./utils/groqClient.js";

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const datasetPath = path.resolve(serverDir, "../scratch/ai_pipeline_test_cases.json");
const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf8"));

const supplemental = [
  ["Hey, how are you?"],
  ["Good morning!"],
  ["How was your day?"],
  ["Okay, thanks!"],
  ["Haha, that's funny."],
  ["See you tomorrow."],
  ["Hello everyone."],
  ["Thank you!"],
  ["Can you handle the authentication module?", "Sure, I'll do it."],
  ["Let's deploy on Friday.", "Actually, Monday."],
  ["Should we choose option A or option B?", "That's option B."],
  ["Let's discuss this."],
  ["We should change something."],
  ["I think that's better."]
];

function messagesFor(texts: string[], prefix: string): RelevanceMessage[] {
  return texts.map((text, index) => ({ id: `${prefix}-${index + 1}`, text, sender_name: "Evaluation" }));
}

const existingConversations = dataset.testCases.map((testCase: any) => [testCase.text]);
const conversations = [...existingConversations, ...supplemental];
const results = conversations.map((texts, index) => {
  const messages = messagesFor(texts, `conversation-${index + 1}`);
  return MessageRelevanceService.classifyBurst(messages);
});

const logicalBurstsAfter = results.filter(result => result.classification !== "ordinary").length;
const existingLogicalBurstsAfter = results.slice(0, existingConversations.length)
  .filter(result => result.classification !== "ordinary").length;
const existingOrdinaryIds = results.slice(0, existingConversations.length)
  .map((result, index) => ({ result, id: dataset.testCases[index].id }))
  .filter(entry => entry.result.classification === "ordinary")
  .map(entry => entry.id);

async function measurePhysicalAttemptScenarios() {
  let retryAttempts = 0;
  await withGroqRetry(async () => {
    retryAttempts++;
    if (retryAttempts === 1) {
      const error: any = new Error("synthetic server failure");
      error.status = 500;
      throw error;
    }
    return true;
  }, 2, 50);

  let fallbackAttempts = 0;
  for (const model of ["primary", "fallback"]) {
    try {
      await withGroqRetry(async () => {
        fallbackAttempts++;
        if (model === "primary") {
          const error: any = new Error("model not found");
          error.status = 404;
          error.code = "model_not_found";
          throw error;
        }
        return true;
      }, 2, 50);
      break;
    } catch (error: any) {
      if (error.code !== "model_not_found") throw error;
    }
  }

  let intentionalAbortAttempts = 0;
  try {
    await withGroqRetry(async () => {
      intentionalAbortAttempts++;
      const error: any = new Error("request superseded");
      error.name = "AbortError";
      error.code = "REQUEST_SUPERSEDED";
      error.intentionalAbort = true;
      throw error;
    }, 2, 50);
  } catch {
    // Expected: intentional cancellation is measured but not retried.
  }

  return { retryAttempts, fallbackAttempts, intentionalAbortAttempts };
}

const physicalAttemptScenarios = await measurePhysicalAttemptScenarios();

console.log(JSON.stringify({
  existingDataset: {
    conversations: existingConversations.length,
    logicalExtractionBurstsBefore: existingConversations.length,
    logicalExtractionBurstsAfter: existingLogicalBurstsAfter,
    successfulPathPhysicalProviderRequests: existingLogicalBurstsAfter,
    logicalReductionPercent: Math.round((1 - existingLogicalBurstsAfter / existingConversations.length) * 10_000) / 100,
    ordinaryCaseIds: existingOrdinaryIds
  },
  supplementedDataset: {
    conversations: conversations.length,
    logicalExtractionBurstsBefore: conversations.length,
    logicalExtractionBurstsAfter: logicalBurstsAfter,
    successfulPathPhysicalProviderRequests: logicalBurstsAfter,
    logicalReductionPercent: Math.round((1 - logicalBurstsAfter / conversations.length) * 10_000) / 100,
    classifications: {
      relevant: results.filter(result => result.classification === "relevant").length,
      ambiguous: results.filter(result => result.classification === "ambiguous").length,
      ordinary: results.filter(result => result.classification === "ordinary").length
    }
  },
  mockedPhysicalAttemptScenarios: {
    oneLogicalBurstWithOneRetry: physicalAttemptScenarios.retryAttempts,
    oneLogicalBurstWithModelFallback: physicalAttemptScenarios.fallbackAttempts,
    oneIntentionallyAbortedBurst: physicalAttemptScenarios.intentionalAbortAttempts
  }
}, null, 2));
