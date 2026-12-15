import {
  clearMarketDataHalt,
  createDatabaseClient,
  listOpenMarketDataHalts,
  sql
} from "../../../../packages/database/src";
import type { ClearRequest, ClearResult, DatabaseOpenRequest, HaltDatabase, ListedHalt, RoleFacts } from "./clear-halt-core";

export function createOperatorDatabase(request: DatabaseOpenRequest): HaltDatabase {
  const client = createDatabaseClient({ runtimeMode: request.runtimeMode, environment: request.environment });
  return {
    roleFacts: async (): Promise<RoleFacts> => {
      const result = await sql<{ readonly current_user: string; readonly superuser: boolean; readonly memberships: readonly string[] }>`
        select current_user::text as current_user, r.rolsuper as superuser,
          coalesce((select array_agg(g.rolname::text order by g.rolname::text)
            from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid), array[]::text[]) as memberships
        from pg_roles r where r.rolname = current_user`.execute(client.database);
      const row = result.rows[0];
      if (row === undefined) throw new Error("Role facts are unavailable.");
      return { currentUser: row.current_user, superuser: row.superuser, memberships: row.memberships };
    },
    listOpenHalts: async (): Promise<readonly ListedHalt[]> => {
      const halts = await listOpenMarketDataHalts(client.database);
      return halts.map((halt) => ({
        haltId: halt.haltId,
        instrumentId: halt.instrumentId,
        reasonCode: halt.reasonCode,
        candidatePrice: halt.candidatePrice,
        referencePrice: halt.referencePrice,
        openedAt: halt.openedAt
      }));
    },
    clearHalt: async (clear: ClearRequest): Promise<ClearResult> => {
      const result = await clearMarketDataHalt(client.database, clear);
      return { resolutionId: result.resolutionId, instrumentId: result.instrumentId, resetExpiresAt: result.resetExpiresAt };
    },
    close: () => client.close()
  };
}
