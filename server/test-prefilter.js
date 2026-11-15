// test-prefilter.js — Quick diagnostic test
// Run with: node --loader ts-node/esm test-prefilter.js
import dotenv from 'dotenv';
dotenv.config();

import { MessageRelevanceService } from './services/ai/MessageRelevanceService.js';

const testMessages = [
  // Previously passing
  "Siddharth prepare the excel sheet.",
  "Assign Siddharth to complete authentication.",
  "siddharth please prepare excel for todays meeting",
  "Siddharth prepare the excel sheet",
  // False positive check
  "How are you today?",
  // The exact messages that FAILED in production logs
  "siddharth take meeting on 2pm",
  "od prepare a excel sheet",
  "od prepare excel sheet",
  // Extra edge cases
  "take meeting at 3pm",
  "siddharth submit report by eod",
  "OD build the dashboard",
];

console.log("=== MessageRelevanceService Test ===\n");
testMessages.forEach((msg, index) => {
  const result = MessageRelevanceService.classifyBurst([{ id: `diagnostic-${index}`, text: msg }]);
  const icon = result.classification === 'ordinary' ? "❌ SKIP" : "✅ PASS";
  console.log(`${icon} [${result.classification}:${result.score}] "${msg}"\n`);
});
