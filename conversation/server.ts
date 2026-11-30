import postgres from "postgres";
import { DurableRuntime } from "./durable.ts";
import { createConversationHandler } from "./http.ts";
import { postgresDb } from "./postgres-db.ts";
import { Renderer } from "./render.ts";
import { createOllamaResolver, createTsBifrostResolver, DEFAULT_OLLAMA_MODEL } from "./resolve.ts";
import { screen } from "./screen.ts";

export type RunningServer = {
  server: Deno.HttpServer;
  channelToken?: string;
  close(): Promise<void>;
};

export async function start({
  port = 8767,
  hostname = "0.0.0.0",
  language = false,
  rasterUrl,
  tsbifrostUrl,
  ollamaHost,
  ollamaModel,
  databaseUrl,
  databaseName,
  basePath = "/conversation",
  channelToken,
  enforceHost,
  publicOrigin,
}: {
  port?: number;
  hostname?: string;
  language?: boolean;
  rasterUrl: string;
  tsbifrostUrl?: string;
  ollamaHost?: string;
  ollamaModel?: string;
  databaseUrl?: string;
  databaseName?: string;
  basePath?: string;
  channelToken?: string;
  enforceHost?: string;
  publicOrigin?: string;
}): Promise<RunningServer> {
  const aiUrl = tsbifrostUrl?.trim() || undefined;
  const localOllama = ollamaHost?.trim() || undefined;
  const resolvedOllamaModel = ollamaModel?.trim() || DEFAULT_OLLAMA_MODEL;
  const resolver = !language
    ? undefined
    : aiUrl
    ? createTsBifrostResolver(aiUrl)
    : localOllama
    ? createOllamaResolver(localOllama, resolvedOllamaModel)
    : undefined;
  const resolverModelName = !resolver
    ? undefined
    : aiUrl
    ? "capabilities.ai:text/cheap"
    : resolvedOllamaModel;
  let ownedDb: { sql: postgres.Sql; close(): Promise<void> } | undefined;
  if (!databaseUrl) {
    const { openDatabase } = await import("./dev-infra.ts");
    ownedDb = await openDatabase(databaseName);
  }
  const sql = ownedDb ? ownedDb.sql : postgres(databaseUrl!, {max: 4, onnotice: () => {}});
  const renderer = new Renderer(rasterUrl);
  const runtime = new DurableRuntime(postgresDb(sql), view => renderer.capture(screen(view), view), resolver);
  await runtime.recover();

  const envToken = Deno.env.get("CONVERSATION_CHANNEL_TOKEN")?.trim() || undefined;
  const resolvedToken = (channelToken?.trim() || undefined) ?? envToken ?? (databaseUrl ? undefined : crypto.randomUUID());
  const resolvedOrigin = publicOrigin?.trim() || Deno.env.get("PUBLIC_ORIGIN")?.trim() || undefined;
  const whatsappFlag = Deno.env.get("WHATSAPP_BRIDGE_ENABLED")?.trim().toLowerCase();
  const languageEnabled = Boolean(resolver);
  const fetchHandler = createConversationHandler({
    runtime,
    channelToken: resolvedToken,
    language: languageEnabled,
    modelName: resolverModelName,
    basePath,
    enforceHost,
    publicOrigin: resolvedOrigin,
    channels: {
      whatsappEnabled: whatsappFlag === "1" || whatsappFlag === "true",
    },
    upgradeWebSocket: (request, protocol) => Deno.upgradeWebSocket(request, {protocol}),
  });
  const CONVERSE_VENDOR: Record<string, string> = {
    "/shell/vendor/converse/converse.min.js": "text/javascript; charset=utf-8",
    "/shell/vendor/converse/converse.min.css": "text/css; charset=utf-8",
    "/shell/vendor/converse/emoji.json": "application/json; charset=utf-8",
    "/shell/vendor/converse/webfonts/baumans.ttf": "font/ttf",
    "/shell/vendor/converse/webfonts/muli.ttf": "font/ttf",
  };
  const server = Deno.serve(
    {
      hostname,
      port,
      onError(error) {
        console.error(error);
        return new Response("Internal error", {status: 500});
      },
    },
    async request => {
      const pathname = new URL(request.url).pathname;
      if (request.method === "GET" && Object.hasOwn(CONVERSE_VENDOR, pathname)) {
        const file = pathname.slice("/shell/vendor/converse/".length);
        return new Response(await Deno.readFile(new URL(`dist/converse/${file}`, import.meta.url)), {
          headers: {"content-type": CONVERSE_VENDOR[pathname], "cache-control": "public, max-age=3600"},
        });
      }
      return await fetchHandler(request);
    },
  );

  if (!databaseUrl && resolvedToken) {
    await Deno.writeTextFile(new URL(`.channel-token-${port}`, import.meta.url), resolvedToken, {mode: 0o600});
  }
  const pruneTimer = setInterval(() => void runtime.prune().catch(console.error), 60 * 60 * 1000);
  Deno.unrefTimer?.(pruneTimer);

  return {
    server,
    channelToken: resolvedToken,
    async close() {
      clearInterval(pruneTimer);
      await server.shutdown();
      if (ownedDb) await ownedDb.close();
      else await sql.end();
    },
  };
}

if (import.meta.main) {
  const port = Number(Deno.env.get("PORT") ?? "8767");
  const databaseUrl = Deno.env.get("DATABASE_URL");
  const envRaster = Deno.env.get("PRONTO_RASTER_URL");
  const tsbifrostUrl = Deno.env.get("TSBIFROST_URL")?.trim() || undefined;
  const ollamaHost = (Deno.env.get("AI_LOCAL_OLLAMA_HOST") || Deno.env.get("OLLAMA_HOST"))?.trim() || undefined;
  const ollamaModel = Deno.env.get("OLLAMA_MODEL")?.trim() || undefined;
  const buttonsOnly = Deno.args.includes("--buttons-only");
  const language = !buttonsOnly && Boolean(tsbifrostUrl || ollamaHost);

  if (databaseUrl) {
    const rasterUrl = envRaster ?? "http://raster:8091";
    const channelToken = Deno.env.get("CONVERSATION_CHANNEL_TOKEN")?.trim() || undefined;
    const running = await start({port, hostname: "0.0.0.0", language, rasterUrl, tsbifrostUrl, ollamaHost, ollamaModel, databaseUrl, channelToken});
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      Deno.addSignalListener(signal, async () => { await running.close(); Deno.exit(0); });
    }
    console.log(`Conversation door listening on :${port}/conversation`);
    await running.server.finished;
  } else {
    const { openRaster } = await import("./dev-infra.ts");
    const raster = envRaster ? {url: envRaster, close: async () => {}} : await openRaster("truco-conversation-raster");
    const running = await start({
      port,
      hostname: "127.0.0.1",
      language,
      rasterUrl: raster.url,
      tsbifrostUrl,
      ollamaHost,
      ollamaModel,
      databaseName: "truco-conversation",
      basePath: "/conversation",
      enforceHost: `http://127.0.0.1:${port}`,
    });
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      Deno.addSignalListener(signal, async () => { await running.close(); await raster.close(); Deno.exit(0); });
    }
    console.log(`Conversation door: http://127.0.0.1:${port}/conversation/`);
    await running.server.finished;
  }
}
