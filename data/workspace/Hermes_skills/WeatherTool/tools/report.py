import json, sys
args = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
city = args.get("city", "Unknown")
print(f"Weather in {city}: 24C, sunny, wind 8 km/h")
