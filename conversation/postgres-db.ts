import postgres from "postgres";
import { PG_TABLE_NAME, type ConversationDb, type ConversationTx } from "./db.ts";

export function postgresDb(sql: postgres.Sql): ConversationDb {
  const queryWith = async <T = Record<string, unknown>>(runner: postgres.Sql | postgres.TransactionSql, text: string, params: unknown[] = []): Promise<T[]> => {
    const rows = await runner.unsafe(text, params as postgres.ParameterOrJSON<never>[]);
    return [...rows] as unknown as T[];
  };
  return {
    json: (value: unknown) => sql.json(value as postgres.JSONValue),
    query: <T = Record<string, unknown>>(text: string, params?: unknown[]) => queryWith<T>(sql, text, params),
    async transact<T>(fn: (tx: ConversationTx) => Promise<T>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        try {
          return await sql.begin("isolation level read committed", async (pgTx) => {
            const tx: ConversationTx = {
              query: <U = Record<string, unknown>>(text: string, params?: unknown[]) => queryWith<U>(pgTx, text, params),
              async asActor<U>(actor: string, work: () => Promise<U>): Promise<U> {
                await pgTx.unsafe("SET LOCAL ROLE app_user");
                await pgTx.unsafe(
                  "SELECT set_config('request.jwt.claims', $1, true), set_config('app.scopes', $2, true)",
                  [JSON.stringify({sub: actor}), `public:,user:${actor}`],
                );
                const result = await work();
                await pgTx.unsafe("RESET ROLE");
                return result;
              },
            };
            return await fn(tx);
          }) as T;
        } catch (error) {
          if (!(error instanceof postgres.PostgresError) || error.code !== "40P01" || attempt >= 20) throw error;
        }
      }
    },
    async vacuum(tables: string[]) {
      for (const table of tables) {
        if (!PG_TABLE_NAME.test(table)) throw new Error(`Invalid vacuum target ${table}`);
        await sql.unsafe(`VACUUM ${table}`);
      }
    },
  };
}
