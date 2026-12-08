import postgres from "postgres";
import { DATABASE } from "../tests/mecha-database.ts";

const shellJson = new URL("../.pronto/shell/index.json", import.meta.url);
const appRoot = new URL("../", import.meta.url);
const pgroll = new URL("../.pronto/database/pgroll/", import.meta.url);

async function resolveOmnishell(): Promise<string> {
  const envDir = Deno.env.get("OMNISHELL_DIR")?.trim();
  if (envDir) return envDir;
  const r = await new Deno.Command("mise", {args: ["where", "github:bonisoft3/omnishell"], stdout: "piped", stderr: "piped"}).output();
  if (!r.success) throw new Error("Cannot locate omnishell via OMNISHELL_DIR or `mise where github:bonisoft3/omnishell`");
  return new TextDecoder().decode(r.stdout).trim();
}

async function docker(...args: string[]) {
  const result = await new Deno.Command("docker", {args, stdout: "piped", stderr: "piped"}).output();
  if (!result.success) throw new Error(`docker ${args[0]}: ${new TextDecoder().decode(result.stderr).trim()}`);
  return new TextDecoder().decode(result.stdout).trim();
}

async function psql(container: string, source: string) {
  const process = new Deno.Command("docker", {
    args: ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(source));
  await writer.close();
  const result = await process.output();
  if (!result.success) throw new Error(`psql: ${new TextDecoder().decode(result.stderr).trim()}`);
}

async function sources() {
  const { migrations } = JSON.parse(await Deno.readTextFile(shellJson)) as { migrations: string[] };
  const ordered = migrations
    .map((rel) => ({ name: rel.split("/").pop()!, rel }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const forward: string[] = [];
  for await (const entry of Deno.readDir(pgroll)) if (entry.name.endsWith(".json")) forward.push(entry.name);
  const steps = (await Promise.all(forward.sort().map(async name => {
    const {operations} = JSON.parse(await Deno.readTextFile(new URL(name, pgroll))) as {operations: {sql?: {up: string}}[]};
    return operations.map(op => op.sql?.up ?? (() => { throw new Error(`${name}: only SQL operations are applied here`); })());
  }))).flat();
  // As the migrate step ends: the engines the program compiles to, over the migrated schema.
  const engines = await Deno.readTextFile(new URL("engines.sql", pgroll));
  const files = [...await Promise.all(ordered.map(({ rel }) => Deno.readTextFile(new URL(rel, appRoot)))), ...steps, engines];
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(files.join("\0"))));
  return {files, digest: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")};
}

export type Database = { sql: postgres.Sql; container: string; close(): Promise<void> };

/** Disposable or named PostgreSQL container holding Truco's baseline plus all forward migrations. */
export async function openDatabase(name?: string): Promise<Database> {
  const {files, digest} = await sources();
  const container = name ?? `truco-conversation-${crypto.randomUUID().slice(0, 8)}`;
  const secret = new URL(`.database-${container}`, import.meta.url);
  const state = name ? await docker("ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.State}}") : "";
  let fresh = false;
  if (!state) {
    await Deno.writeTextFile(secret, crypto.randomUUID(), {mode: 0o600, createNew: true});
    await docker(
      "run", "-d", ...(name ? [] : ["--rm"]), "--name", container, "-p", "127.0.0.1::5432",
      "-e", `POSTGRES_PASSWORD=${await Deno.readTextFile(secret)}`, DATABASE,
    );
    fresh = true;
  } else if (state !== "running") await docker("start", container);
  for (let i = 0; ; i++) {
    const ready = await new Deno.Command("docker", {args: ["exec", container, "pg_isready", "-h", "127.0.0.1", "-qU", "postgres"]}).output();
    if (ready.success) break;
    if (i >= 80) throw new Error("PostgreSQL did not start");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (fresh) {
    for (const source of files) await psql(container, source);
    await psql(container, `CREATE TABLE conversation.applied (digest text NOT NULL); INSERT INTO conversation.applied VALUES ('${digest}');`);
  }
  const port = (await docker("port", container, "5432/tcp")).split("\n")[0].split(":").at(-1);
  const sql = postgres({
    host: "127.0.0.1",
    port: Number(port),
    user: "postgres",
    password: await Deno.readTextFile(secret),
    database: "postgres",
    max: 4,
    onnotice: () => {},
  });
  const [applied] = await sql`SELECT digest FROM conversation.applied`;
  if (applied.digest !== digest) {
    await sql.end();
    throw new Error(`${container} carries other migrations; remove it with docker rm -f ${container} and its .database-${container} to start over`);
  }
  return {
    sql,
    container,
    async close() {
      await sql.end();
      if (!name) {
        await docker("stop", container);
        await Deno.remove(secret);
      }
    },
  };
}

export type Raster = { url: string; close(): Promise<void> };

/** Omnishell's raster terminal built from the tree and run on a free loopback port. */
export async function openRaster(name?: string): Promise<Raster> {
  const omnishell = await resolveOmnishell();
  const projectName = "truco-conversation";
  const composeArgs = ["compose", "-f", ".bayt/compose.yaml", "--profile", "raster-image"];
  const build = await new Deno.Command("docker", {
    args: [...composeArgs, "build", "--quiet", "raster-image"],
    cwd: omnishell,
    env: {COMPOSE_PROJECT_NAME: projectName},
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!build.success) throw new Error("raster image build failed");
  const cfgOut = await new Deno.Command("docker", {
    args: [...composeArgs, "config", "--format", "json"],
    cwd: omnishell,
    env: {COMPOSE_PROJECT_NAME: projectName},
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!cfgOut.success) throw new Error(`docker compose config: ${new TextDecoder().decode(cfgOut.stderr).trim()}`);
  const cfg = JSON.parse(new TextDecoder().decode(cfgOut.stdout)) as {
    services?: Record<string, { image?: string }>;
  };
  const tag = cfg.services?.["raster-image"]?.image ?? cfg.services?.["plugins_omnishell-raster-image"]?.image;
  if (!tag) throw new Error("raster-image service defines no image tag");
  const image = await docker("image", "inspect", "--format", "{{.Id}}", tag);
  const container = name ?? `truco-raster-${crypto.randomUUID().slice(0, 8)}`;
  const running = name ? await docker("ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Image}} {{.State}}") : "";
  if (running && running !== `${image} running`) await docker("rm", "-f", container);
  if (running !== `${image} running`) await docker("run", "-d", ...(name ? [] : ["--rm"]), "--name", container, "-p", "127.0.0.1::8091", image);
  const port = (await docker("port", container, "8091/tcp")).split("\n")[0].split(":").at(-1);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const ok = await fetch(`${url}/health`).then(res => { res.body?.cancel(); return res.ok; }, () => false);
    if (ok) break;
    if (i >= 80) throw new Error(`raster at ${url} did not become healthy`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return {url, async close() { if (!name) await docker("stop", container); }};
}
