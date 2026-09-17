#!/usr/bin/env python3
"""Unit conversion tool."""
import json, sys

M = {"mm": 0.001, "cm": 0.01, "m": 1.0, "km": 1000.0, "mi": 1609.344, "yd": 0.9144, "ft": 0.3048, "in": 0.0254}
W = {"g": 1.0, "kg": 1000.0, "lb": 453.59237, "oz": 28.349523125}
args = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
v, u1, u2 = float(args.get("value", 0)), str(args.get("from", "")).lower(), str(args.get("to", "")).lower()
temp = {"c", "f", "k"}
result = None
if u1 in temp and u2 in temp:
    c = v if u1 == "c" else (v - 32) * 5 / 9 if u1 == "f" else v - 273.15
    result = c if u2 == "c" else (c * 9 / 5 + 32) if u2 == "f" else c + 273.15
elif u1 in M and u2 in M:
    result = v * M[u1] / M[u2]
elif u1 in W and u2 in W:
    result = v * W[u1] / W[u2]
print(json.dumps({"input": {"value": v, "unit": u1}, "output": {"value": round(result, 6) if result is not None else None, "unit": u2}}))
