import pg from "pg";
import { config } from "../config.js";
import { disconnect } from "./prisma.js";
import { resetDatabase, waitForDatabase } from "./reset.js";
import { seed } from "./seed.js";

/**
 * Prepara um banco NOVO (ex.: Neon recém-criado) na subida da API.
 * Só age quando o banco está vazio: sem a tabela `users` ou sem nenhum usuário.
 * Com dados, não mexe em nada. Desligue com AUTO_SETUP=false.
 */
export async function ensureDatabaseReady() {
  if (config.env === "test" || process.env.AUTO_SETUP === "false") return;
  await waitForDatabase(config.databaseUrl, 10);
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  let empty = true;
  try {
    const { rows } = await client.query("SELECT to_regclass('public.users') IS NOT NULL AS has_users");
    if (rows[0]?.has_users) {
      const count = await client.query("SELECT count(*)::int AS n FROM public.users");
      empty = count.rows[0].n === 0;
    }
  } finally {
    await client.end();
  }
  if (!empty) return;
  console.log("Banco vazio: criando tabelas e dados iniciais (db:setup automático)...");
  await resetDatabase(config.databaseUrl);
  await seed();
  await disconnect();
  console.log("Banco sislar pronto.");
}
