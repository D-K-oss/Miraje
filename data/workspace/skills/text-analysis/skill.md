---
name: Text Analysis
description: Analyze text for statistics (words, sentences, reading time, top keywords).
version: 1.0.0
---

# Text Analysis

When the user asks you to analyze, score or summarize the statistics of a text,
run the bundled Python tool:

```tool
{"name": "run_skill", "args": {"id": "text-analysis", "tool": "count.py", "args": {}, "input": "<the text>"}}
```

- Pass the text to analyze through the `input` field (it is piped to stdin).
- Report words, unique words, sentences, reading time and the top keywords.
