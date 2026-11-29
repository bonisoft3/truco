export interface ConversationTx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  asActor<T>(actor: string, fn: () => Promise<T>): Promise<T>;
}

export interface ConversationDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  transact<T>(fn: (tx: ConversationTx) => Promise<T>): Promise<T>;
  json(value: unknown): unknown;
  vacuum?(tables: string[]): Promise<void>;
}

export type PGliteQuery = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

export type PGliteDatabase = PGliteQuery & {
  transaction<T>(fn: (tx: PGliteQuery) => Promise<T>): Promise<T>;
};

const HEX_ESCAPE = /\\x([0-9a-fA-F]+)/;

/** Normalizes PostgreSQL / PGlite bytea outputs into a Uint8Array. */
export function normalizeBytes(value: unknown): Uint8Array<ArrayBuffer> {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value && typeof value === "object" && "type" in value && "data" in value && Array.isArray((value as { data: unknown[] }).data)) {
    return new Uint8Array((value as { data: number[] }).data);
  }
  if (typeof value === "string") {
    const match = HEX_ESCAPE.exec(value);
    if (match) {
      const hex = match[1];
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
  }
  throw new Error(`Unexpected bytea value: ${typeof value}`);
}

export const PG_TABLE_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

export function pgliteDb(database: PGliteDatabase): ConversationDb {
  return {
    json: (value: unknown) => JSON.stringify(value),
    async query<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
      return (await database.query<T>(text, params)).rows;
    },
    async transact<T>(fn: (tx: ConversationTx) => Promise<T>): Promise<T> {
      return await database.transaction(async (pgTx) => {
        const tx: ConversationTx = {
          async query<U = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<U[]> {
            return (await pgTx.query<U>(text, params)).rows;
          },
          async asActor<U>(actor: string, work: () => Promise<U>): Promise<U> {
            await pgTx.query("SET LOCAL ROLE app_user");
            await pgTx.query(
              "SELECT set_config('request.jwt.claims', $1, true), set_config('app.scopes', $2, true)",
              [JSON.stringify({sub: actor}), `public:,user:${actor}`],
            );
            const result = await work();
            await pgTx.query("RESET ROLE");
            return result;
          },
        };
        return await fn(tx);
      });
    },
    async vacuum(tables: string[]) {
      for (const table of tables) {
        if (!PG_TABLE_NAME.test(table)) throw new Error(`Invalid vacuum target ${table}`);
        await database.query(`VACUUM ${table}`);
      }
    },
  };
}
