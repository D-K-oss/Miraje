#!/usr/bin/env python3
"""Text statistics tool. Reads text on stdin, prints a JSON report."""
import json
import re
import sys
from collections import Counter

STOP = set("the a an and or but of to in on for with is are was were be been it its this that as at by from".split())

def main():
    text = sys.stdin.read()
    words = re.findall(r"[A-Za-z\u00C0-\u024F']+", text)
    sentences = [s for s in re.split(r"[.!?]+", text) if s.strip()]
    unique = Counter(w.lower() for w in words)
    keywords = [
        {"word": w, "count": c}
        for w, c in unique.most_common(8)
        if w not in STOP and c > 1 and len(w) > 2
    ][:5]
    per_min = 220
    print(json.dumps({
        "words": len(words),
        "unique_words": len(unique),
        "sentences": len(sentences),
        "chars": len(text),
        "reading_time_min": round(len(words) / per_min, 2),
        "top_keywords": keywords,
    }))

if __name__ == "__main__":
    main()
