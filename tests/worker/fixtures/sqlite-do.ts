import { DatabaseSync } from 'node:sqlite';

export interface SqliteDoFixture {
  database: DatabaseSync;
  sql: {
    exec(query: string, ...params: unknown[]): { toArray: () => Record<string, unknown>[] };
  };
  storage: {
    sql: {
      exec(query: string, ...params: unknown[]): { toArray: () => Record<string, unknown>[] };
    };
    getAlarm: () => Promise<number | null>;
    setAlarm: (at: number) => Promise<void>;
    deleteAlarm: () => Promise<void>;
    transactionSync: <T>(callback: () => T) => T;
  };
  state: DurableObjectState;
  getAlarmValue: () => number | null;
  waitUntilCalls: Promise<unknown>[];
}

export function createSqliteDoFixture(): SqliteDoFixture {
  const database = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...params: unknown[]) {
      let result: Record<string, unknown>[] = [];
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        result = database.prepare(query).all(...(params as never[])) as Record<string, unknown>[];
      } else if (params.length) {
        database.prepare(query).run(...(params as never[]));
      } else {
        database.exec(query);
      }
      return { toArray: () => result };
    },
  };
  let alarm: number | null = null;
  const storage = {
    sql,
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    transactionSync<T>(callback: () => T): T {
      database.exec('BEGIN');
      try {
        const value = callback();
        database.exec('COMMIT');
        return value;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const waitUntilCalls: Promise<unknown>[] = [];
  const state = {
    storage,
    waitUntil: (work: Promise<unknown>) => {
      waitUntilCalls.push(work);
    },
  } as unknown as DurableObjectState;

  return {
    database,
    sql,
    storage,
    state,
    getAlarmValue: () => alarm,
    waitUntilCalls,
  };
}
