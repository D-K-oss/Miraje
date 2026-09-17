// Skill: Slugify
// Description: Turn a phrase into a URL-safe slug.
// Usage: node slugify.js '{"text":"Hello World Example"}'
const args = JSON.parse(process.argv[2] || "{}");
const slug = String(args.text || "")
  .toLowerCase()
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");
console.log(JSON.stringify({ slug }));
