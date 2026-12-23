# Message Relevance Filter Evaluation

Evaluation command:

```bash
npm run evaluate:relevance
```

The baseline represents the previous architecture: every persisted conversation
burst reaching the worker is logically eligible for Groq. The filtered result
forwards `relevant` and `ambiguous` classifications and skips `ordinary` bursts.

| Dataset | Conversations | Baseline logical bursts | Filtered logical bursts | Successful-path physical requests | Logical reduction |
| --- | ---: | ---: | ---: | ---: | ---: |
| Existing `scratch/ai_pipeline_test_cases.json` | 50 | 50 | 50 | 50 | 0% |
| Existing dataset plus supplemental ordinary/contextual cases | 64 | 64 | 56 | 56 | 12.5% |

The existing dataset intentionally contains 50 organizationally meaningful
messages. Retaining all 50 calls is the desired high-recall result, not a missed
optimization. The supplemented evaluation adds greetings, thanks, laughter,
social questions, contextual replies, and ambiguous organizational statements.
Its classifications were:

- 50 relevant
- 6 ambiguous (forwarded conservatively)
- 8 ordinary (skipped)

These figures measure logical-burst reduction on the checked-in evaluation set;
they are not a claim about production traffic or monetary savings.

The evaluator also executes mocked physical-attempt scenarios through the retry
utility. One transient provider failure produces two physical attempts, one
model fallback produces two physical attempts, and an intentional cancellation
produces one physical attempt with no retry. Production logs emit one
`AI_GROQ_REQUEST` event for every physical attempt.
