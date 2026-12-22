import type { ServerResponse } from "node:http";

const migrationGuide = "https://github.com/HiveMagnus/HiveMem/blob/main/HIVEMEM_API.md#dashboard-migration-map";
const counter = "hivemem_ts_dashboard_requests_total";
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

// Only these templates may reach Prometheus. A star matches one identifier.
// The migration map test exercises every API entry through the HTTP server.
const routes = ([
  ["GET", "/dashboard"],
  ["GET", "/dashboard/memories/*"],
  ["POST", "/dashboard/login"],
  ["GET", "/dashboard/api/memory-options"],
  ["GET", "/dashboard/api/command-palette"],
  ["POST", "/dashboard/api/memories"],
  ["GET", "/dashboard/api/memories/*"],
  ["GET", "/dashboard/api/memories/*/detail"],
  ["PUT", "/dashboard/api/memories/*"],
  ["DELETE", "/dashboard/api/memories/*"],
  ["GET", "/dashboard/api/agents/*/memories"],
  ["GET", "/dashboard/api/sessions"],
  ["GET", "/dashboard/api/sessions/*/memories"],
  ["GET", "/dashboard/api/queue/status"],
  ["GET", "/dashboard/api/queue/jobs/*"],
  ["GET", "/dashboard/api/queue/jobs/*/runbook"],
  ["POST", "/dashboard/api/queue/run-next"],
  ["POST", "/dashboard/api/queue/jobs/*/run"],
  ["POST", "/dashboard/api/queue/jobs/*/retry"],
  ["DELETE", "/dashboard/api/queue/jobs/*"],
  ["GET", "/dashboard/api/conflicts"],
  ["POST", "/dashboard/api/conflicts/*/resolve"],
  ["POST", "/dashboard/api/context/preview"],
  ["POST", "/dashboard/api/search/explain"],
  ["GET", "/dashboard/api/graph/neighborhood"],
  ["POST", "/dashboard/api/lifecycle/retention/apply"],
  ["POST", "/dashboard/api/lifecycle/forget-me"],
  ["POST", "/dashboard/api/archive/search"],
  ["POST", "/dashboard/api/memories/compactions"],
  ["POST", "/dashboard/api/memories/negotiations"],
  ["POST", "/dashboard/api/memories/multimodal"],
  ["POST", "/dashboard/api/memories/critic/review"],
  ["GET", "/dashboard/api/consolidation/status"],
  ["GET", "/dashboard/api/consolidation/logs"],
  ["GET", "/dashboard/api/consolidation/logs/*"],
  ["GET", "/dashboard/api/peers/*/conclusions"],
  ["GET", "/dashboard/api/peers/*/representation"],
  ["POST", "/dashboard/api/peers/*/dream"],
  ["POST", "/dashboard/api/reasoning/providers/compare"],
  ["GET", "/dashboard/api/webhooks"],
  ["POST", "/dashboard/api/webhooks"],
  ["POST", "/dashboard/api/webhooks/test"],
  ["GET", "/dashboard/api/webhooks/deliveries"],
] as const).map(([method, route]) => ({
  method, route, pattern: new RegExp(`^${route.replaceAll("*", "[^/]+")}$`, "u"),
}));

function outcome(status: number): string {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  if (status >= 300) return "redirect";
  return "success";
}

/** Per-server, in-memory aggregates. Do not persist caller data or read request bodies. */
export class DashboardUsage {
  private readonly counts = new Map<string, number>();

  observe(response: ServerResponse, method: string, pathname: string): void {
    if (pathname !== "/dashboard" && !pathname.startsWith("/dashboard/")) return;
    response.appendHeader("Link", `<${migrationGuide}>; rel="deprecation"`);
    const verb = methods.has(method) ? method : "OTHER";
    const route = routes.find(entry => entry.method === verb && entry.pattern.test(pathname))?.route ?? "other";
    response.once("finish", () => {
      const labels = `method="${verb}",route="${route}",outcome="${outcome(response.statusCode)}"`;
      this.counts.set(labels, (this.counts.get(labels) ?? 0) + 1);
    });
  }

  metricsText(): string {
    return [
      `# HELP ${counter} Completed requests to the deprecated dashboard, including refusals`,
      `# TYPE ${counter} counter`,
      ...Array.from(this.counts, ([labels, count]) => `${counter}{${labels}} ${count}`),
    ].join("\n") + "\n";
  }
}
