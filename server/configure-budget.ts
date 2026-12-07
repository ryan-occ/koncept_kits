import { readFile } from "node:fs/promises";
import { BudgetPolicySchema } from "./ai-budget";
import { PostgresStore } from "./store";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--apply") throw new Error("Usage: npm run budget:configure -- --apply <policy.json>");
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is required; no memory fallback.");
  const file = await readFile(args[1], "utf8");
  if (Buffer.byteLength(file) > 128 * 1024) throw new Error("Budget configuration too large.");
  const policy = BudgetPolicySchema.parse(JSON.parse(file));
  const store = new PostgresStore(url);
  try {
    await store.init();
    await store.setBudgetPolicy(policy);
    console.log("AI budget policy saved.");
  } finally { await store.close(); }
}
main().catch(() => { console.error("Budget configuration failed. Check the input file and database configuration."); process.exitCode = 1; });
