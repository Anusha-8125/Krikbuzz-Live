import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { Pool } = pg;
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000
});
const here = path.dirname(fileURLToPath(import.meta.url));
export async function initDb() {
  const sql = fs.readFileSync(path.join(here, '../schema.sql'), 'utf8');
  await pool.query(sql);
}
