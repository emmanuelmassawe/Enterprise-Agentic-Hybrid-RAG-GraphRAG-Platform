import { createProductionApi } from "./app.js";
import type { ApiEnv } from "./env.js";

/**
 * Private api Worker entrypoint (agent.md §5.1). No routes and
 * workers_dev=false — only the gateway service binding can call this.
 */
export default {
  async fetch(req: Request, env: ApiEnv): Promise<Response> {
    const app = createProductionApi(env);
    return app.fetch(req, env);
  },
};
