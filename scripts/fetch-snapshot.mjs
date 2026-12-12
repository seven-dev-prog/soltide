#!/usr/bin/env node
// Fetch ONE real scanner snapshot and store it atomically as data/snapshot.json.
// Keyless by default (3 calls); uses COINGECKO_API_KEY from env/.env when set.
// A 429 stops that provider inside the adapter — this script never retries.
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchSnapshot } from "../lib/coingecko.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
try { process.loadEnvFile(join(ROOT, ".env")); } catch { /* keyless */ }
const file = join(ROOT, "data/snapshot.json");
const snapshot = await fetchSnapshot();
await mkdir(dirname(file), { recursive: true });
const tmp = `${file}.${process.pid}.tmp`; // never the server refresh tmp
await writeFile(tmp, JSON.stringify(snapshot, null, 2) + "\n");
await rename(tmp, file);
console.log(JSON.stringify({
  fetchedAt: snapshot.fetchedAt, mode: snapshot.mode,
  pools: snapshot.pools.length,
  tokens: new Set(snapshot.pools.map((p) => p.base?.mint).filter(Boolean)).size,
  sol: snapshot.sol, notes: snapshot.notes,
  apiCalls: snapshot.apiCalls.map((c) => ({ status: c.status, url: c.url })),
}, null, 2));
