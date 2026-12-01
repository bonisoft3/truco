import { pgliteDb, type PGliteDatabase } from "./db.ts";
import { DurableRuntime } from "./durable.ts";
import { createConversationHandler } from "./http.ts";
import { Renderer } from "./render.ts";
import { createCloudflareAiResolver, DEFAULT_CLOUDFLARE_MODEL, type CloudflareAiBinding } from "./resolve.ts";
import { screen } from "./screen.ts";

type RasterNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
};

export function createHatch({ database, env }: { database: PGliteDatabase; env: Record<string, unknown> }) {
  const raster = env.RASTER as RasterNamespace | undefined;
  const renderer = new Renderer("http://raster.internal", (input, init) => {
    if (!raster) throw new Error("RASTER container binding is missing");
    const stub = raster.get(raster.idFromName("raster"));
    return stub.fetch(input, init);
  });
  const ai = env.AI as CloudflareAiBinding | undefined;
  const resolver = ai && typeof ai.run === "function" ? createCloudflareAiResolver(ai) : undefined;
  const runtime = new DurableRuntime(pgliteDb(database), view => renderer.capture(screen(view), view), resolver);
  const channelToken = typeof env.CONVERSATION_CHANNEL_TOKEN === "string" && env.CONVERSATION_CHANNEL_TOKEN.trim()
    ? env.CONVERSATION_CHANNEL_TOKEN.trim()
    : undefined;
  const publicOrigin = typeof env.PUBLIC_ORIGIN === "string" && env.PUBLIC_ORIGIN.trim()
    ? env.PUBLIC_ORIGIN.trim()
    : undefined;
  const whatsappFlag = typeof env.WHATSAPP_BRIDGE_ENABLED === "string"
    ? env.WHATSAPP_BRIDGE_ENABLED.trim().toLowerCase()
    : "";
  const whatsappEnabled = whatsappFlag === "1" || whatsappFlag === "true"
    || (whatsappFlag === "" && Boolean(env.HATCH_WHATSAPP));
  let recovery: Promise<void> | undefined;
  const ensureRecovered = () => {
    recovery ??= runtime.recover().catch(error => {
      recovery = undefined;
      throw error;
    });
    return recovery;
  };
  const fetchHandler = createConversationHandler({
    runtime,
    channelToken,
    language: Boolean(resolver),
    modelName: resolver ? DEFAULT_CLOUDFLARE_MODEL : undefined,
    basePath: "/conversation",
    publicOrigin,
    channels: {
      whatsappEnabled,
    },
    upgradeWebSocket(_request, protocol) {
      const Pair = (globalThis as unknown as { WebSocketPair?: new () => [WebSocket, WebSocket] }).WebSocketPair;
      if (!Pair) throw new Error("WebSocketPair unavailable in Worker runtime");
      const [client, server] = new Pair();
      (server as unknown as { accept(): void }).accept();
      return {
        socket: server,
        response: new Response(null, {
          status: 101,
          headers: {"sec-websocket-protocol": protocol},
          webSocket: client,
        } as ResponseInit & { webSocket: WebSocket }),
      };
    },
  });
  return {
    async fetch(request: Request) {
      if (new URL(request.url).pathname !== "/conversation/health") {
        await ensureRecovered();
      }
      return await fetchHandler(request);
    },
    async sweep() {
      await ensureRecovered();
      await runtime.prune();
    },
  };
}
