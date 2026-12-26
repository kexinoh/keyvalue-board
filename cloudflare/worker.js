import { handleRequest } from "../core/app.js";

function createD1Adapter(d1) {
  return {
    async first(sql, params = []) {
      return await d1.prepare(sql).bind(...params).first();
    },
    async all(sql, params = []) {
      const res = await d1.prepare(sql).bind(...params).all();
      return res.results ?? [];
    },
    async run(sql, params = []) {
      return await d1.prepare(sql).bind(...params).run();
    },
    async batch(stmts) {
      const prepared = stmts.map((s) => d1.prepare(s.sql).bind(...(s.params ?? [])));
      const results = await d1.batch(prepared);
      return results.map((r) => r.results ?? []);
    },
  };
}

export default {
  async fetch(request, env) {
    const db = createD1Adapter(env.DB);
    return await handleRequest(request, env, db);
  },
};
