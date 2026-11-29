import { createProductionGateway } from "./app.js";
import type { GatewayEnv } from "./env.js";

/**
 * Gateway Worker entrypoint (agent.md §5.1). The only public Worker.
 * `api` is reachable solely through the API service binding.
 */
export default {
  async fetch(req: Request, env: GatewayEnv): Promise<Response> {
    const app = createProductionGateway(env);
    return app.fetch(req, env);
  },
};
