/**
 * Smoke helper (called by scripts/local-smoke.cjs after seed-showcase.ts).
 *
 * The shared demo tokens map to fixed synthetic users, and personal tokens need LINE
 * to be configured, so the seeded showcase manager cannot authenticate over HTTP in the
 * isolated smoke. Instead this calls the real households router with the manager as the
 * context user, against the same seeded SQLite file. Prints one JSON line.
 */
import "dotenv/config";

import { dbManager } from "../src/server/database/adapter";
import { householdsRouter } from "../src/server/routers/households";
import { SHOWCASE_RESIDENT } from "../src/server/services/showcaseSeedData";

async function main(): Promise<void> {
  await dbManager.connect();
  const manager = dbManager
    .getRawSqlite()
    .prepare(`SELECT id, role FROM users WHERE openId = ?`)
    .get(SHOWCASE_RESIDENT.openId) as { id: number; role: string } | undefined;
  if (!manager) throw new Error("showcase manager was not seeded");
  const caller = householdsRouter.createCaller({ user: manager } as never);
  const mine = await caller.mine();
  console.log(
    JSON.stringify({
      myRole: mine.myRole,
      consentRequired: mine.consentRequired,
      roles: mine.members.map((m) => m.memberRole).sort(),
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
