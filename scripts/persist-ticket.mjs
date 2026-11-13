/**
 * Drive the shipped triage edge function's create_tickets write, stop that
 * process, restart the database, then read the same ticket from a new process.
 *
 * Usage:
 *   node scripts/persist-ticket.mjs journey --slot-config <env-file> --rest-port <n> --deno <deno.exe>
 *   node scripts/persist-ticket.mjs read --rest-url <url> --anon-key <jwt> --id <uuid> --subject <s> --body <b>
 *
 * The journey command never prints database passwords or signing secrets.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fn = join(root, "supabase", "functions", "triage", "index.ts");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

function jwt(secret, payload) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i === -1) continue;
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("exit", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function docker(args) {
  const result = await run("docker", args);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`docker ${args[0]} failed (${result.code}): ${detail}`);
  }
  return result;
}

async function waitRest(url, jwtKey, prefix = "/rest/v1") {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${url}${prefix}/tickets?select=id&limit=1`, {
        headers: { apikey: jwtKey, Authorization: `Bearer ${jwtKey}` },
      });
      if (res.ok) return;
    } catch {
      // container still starting
    }
    await delay(1000);
  }
  throw new Error("postgrest did not become ready");
}

function startPrefixProxy(listenPort, upstreamOrigin) {
  const upstream = new URL(upstreamOrigin);
  const server = http.createServer((req, res) => {
    const incoming = new URL(req.url, "http://127.0.0.1");
    let path = incoming.pathname;
    if (path.startsWith("/rest/v1")) path = path.slice("/rest/v1".length) || "/";
    const target = new URL(path + incoming.search, upstream);
    const headers = { ...req.headers, host: upstream.host };
    const proxied = http.request(target, { method: req.method, headers }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    proxied.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(proxied);
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(Number(listenPort), "127.0.0.1", () => resolvePromise(server));
  });
}

async function ensureDatabase(envPath, restPort) {
  const env = parseEnv(readFileSync(envPath, "utf8"));
  const secret = env.JWT_SECRET;
  const password = env.DB_PASSWORD;
  const data = env.DATA_DIR;
  const init = join(data, "init");
  mkdirSync(init, { recursive: true });
  const roles = readFileSync(join(root, "scripts", "local-db", "00-roles.sql"), "utf8")
    .replace("replace-me", password);
  writeFileSync(join(init, "00-roles.sql"), roles);
  const migrations = [
    "20261010040415_create_support_desk_schema.sql",
    "20261010040743_add_match_kb_articles_rpc.sql",
    "20261010073913_create_usage_counters.sql",
    "20261012090000_lock_down_table_writes.sql",
  ];
  migrations.forEach((name, index) => {
    cpSync(join(root, "supabase", "migrations", name), join(init, `${index + 1}-${name}`));
  });
  cpSync(join(root, "scripts", "local-db", "99-grants.sql"), join(init, "99-grants.sql"));

  const network = "bmasd-s0";
  const dbName = "bmasd-s0-db";
  const restName = "bmasd-s0-web";
  const upstreamPort = String(Number(restPort) + 6);
  const labels = [
    "--label", "agentports.project=bmasd",
    "--label", "agentports.instance=s0",
    "--label", "agentports.owner=0285",
  ];
  const nets = await docker(["network", "ls", "--format", "{{.Name}}"]);
  if (!nets.stdout.split(/\r?\n/).includes(network)) {
    await docker(["network", "create", network]);
  }
  const existing = await docker(["ps", "-a", "--format", "{{.Names}}"]);
  const names = new Set(existing.stdout.split(/\r?\n/).filter(Boolean));
  if (!names.has(dbName)) {
    await docker([
      "run", "-d", "--name", dbName, "--network", network, "--network-alias", dbName,
      ...labels,
      "-e", "POSTGRES_PASSWORD=" + password,
      "-e", "POSTGRES_DB=support",
      "-v", "bmasd-s0-pgdata:/var/lib/postgresql/data",
      "-v", `${init}:/docker-entrypoint-initdb.d:ro`,
      "pgvector/pgvector:pg16",
    ]);
  } else {
    await docker(["start", dbName]);
  }
  if (!names.has(restName)) {
    await docker([
      "run", "-d", "--name", restName, "--network", network,
      ...labels,
      "-p", `127.0.0.1:${upstreamPort}:3000`,
      "-e", `PGRST_DB_URI=postgres://authenticator:${password}@${dbName}:5432/support`,
      "-e", "PGRST_DB_SCHEMAS=public",
      "-e", "PGRST_DB_ANON_ROLE=anon",
      "-e", "PGRST_JWT_SECRET=" + secret,
      "-e", "PGRST_DB_EXTRA_SEARCH_PATH=public",
      "postgrest/postgrest:v12.2.3",
    ]);
  } else {
    await docker(["start", restName]);
  }
  for (let i = 0; i < 90; i++) {
    const ready = await run("docker", ["exec", dbName, "pg_isready", "-U", "postgres", "-d", "support"]);
    if (ready.code === 0) break;
    if (i === 89) throw new Error("postgres did not become ready");
    await delay(1000);
  }
  await docker(["restart", restName]);
  const upstream = `http://127.0.0.1:${upstreamPort}`;
  const serviceKey = jwt(secret, { role: "service_role", iss: "local-journey" });
  const anonKey = jwt(secret, { role: "anon", iss: "local-journey" });
  await waitRest(upstream, serviceKey, "");
  return { upstream, upstreamPort, serviceKey, anonKey, dbName, restName };
}

async function writeTicket(denoBin, restUrl, serviceKey) {
  const child = spawn(denoBin, ["run", "--allow-net", "--allow-env", fn], {
    cwd: root,
    env: {
      ...process.env,
      SUPABASE_URL: restUrl,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      TRIAGE_PORT: "0",
      DAILY_CALL_LIMIT: "50",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let log = "";
  child.stdout.on("data", (c) => { log += c; });
  child.stderr.on("data", (c) => { log += c; });
  let url = "";
  for (let i = 0; i < 180 && !url; i++) {
    const match = log.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (match) url = match[1];
    else await delay(250);
    if (child.exitCode !== null) break;
  }
  let ready = false;
  if (url) {
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch(url, { method: "OPTIONS" });
        if (res.status === 200) { ready = true; break; }
      } catch {
        // still binding
      }
      await delay(250);
    }
  }
  if (!ready) {
    child.kill();
    throw new Error(`triage function did not listen: ${log.slice(-800)}`);
  }
  const subject = "Synthetic billing question " + randomBytes(4).toString("hex");
  const body = "The October invoice total does not match the quoted plan.";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "create_tickets",
      tickets: [{ subject, body, customer_tier: "pro", prior_contacts_7d: 1 }],
    }),
  });
  const payload = await res.json();
  child.kill();
  await new Promise((done) => child.on("exit", done));
  if (!res.ok) throw new Error(`create_tickets HTTP ${res.status}: ${JSON.stringify(payload)}`);
  const ticket = payload.tickets && payload.tickets[0];
  if (!ticket || ticket.subject !== subject || ticket.body !== body) {
    throw new Error("create_tickets did not echo the written ticket");
  }
  console.log(`writer_pid=${child.pid} writer_stopped=1 ticket_id=${ticket.id}`);
  return { id: ticket.id, subject, body };
}

async function readTicket(restUrl, anonKey, id, subject, body) {
  const res = await fetch(
    `${restUrl}/rest/v1/tickets?id=eq.${encodeURIComponent(id)}&select=id,subject,body`,
    { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, Accept: "application/json" } },
  );
  const payload = await res.json();
  if (!res.ok) throw new Error(`ticket read HTTP ${res.status}: ${JSON.stringify(payload)}`);
  const data = Array.isArray(payload) ? payload[0] : payload;
  if (!data) throw new Error("ticket missing after restart");
  if (data.subject !== subject || data.body !== body) {
    throw new Error(`readback mismatch subject=${data.subject} body=${data.body}`);
  }
  console.log(`read_id=${data.id}`);
  console.log(`read_subject=${data.subject}`);
  console.log(`read_body=${data.body}`);
}

if (process.argv[2] === "read") {
  await readTicket(arg("--rest-url"), arg("--anon-key"), arg("--id"), arg("--subject"), arg("--body"));
} else if (process.argv[2] === "journey") {
  const envPath = arg("--slot-config");
  const restPort = arg("--rest-port");
  const denoBin = arg("--deno");
  if (!envPath || !restPort || !denoBin) throw new Error("journey requires --slot-config --rest-port --deno");
  if (!existsSync(envPath)) {
    const secret = randomBytes(32).toString("hex");
    const password = randomBytes(18).toString("hex");
    const data = dirname(envPath);
    mkdirSync(data, { recursive: true });
    writeFileSync(envPath, `JWT_SECRET=${secret}\nDB_PASSWORD=${password}\nDATA_DIR=${data}\n`, { encoding: "utf8" });
  }
  const db = await ensureDatabase(envPath, restPort);
  const proxy = await startPrefixProxy(restPort, db.upstream);
  const restUrl = `http://127.0.0.1:${restPort}`;
  await waitRest(restUrl, db.serviceKey);
  const written = await writeTicket(denoBin, restUrl, db.serviceKey);
  await docker(["restart", db.dbName]);
  await docker(["restart", db.restName]);
  await waitRest(db.upstream, db.serviceKey, "");
  const reader = spawn(process.execPath, [
    fileURLToPath(import.meta.url),
    "read",
    "--rest-url", restUrl,
    "--anon-key", db.anonKey,
    "--id", written.id,
    "--subject", written.subject,
    "--body", written.body,
  ], { cwd: root, stdio: "inherit", windowsHide: true });
  const code = await new Promise((done) => reader.on("exit", done));
  proxy.close();
  if (code !== 0) process.exit(code ?? 1);
  console.log("persist_ok=1");
} else {
  console.error("use journey or read");
  process.exit(2);
}
