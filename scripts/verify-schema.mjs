// Applies the migration to an in-process Postgres (PGlite) and checks the access model.
import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const db = new PGlite();

// The minimum of Supabase's platform schema that the migration depends on,
// including its default grants, which the migration must revoke.
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  create schema auth; create table auth.users (id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated; grant all on storage.objects to anon, authenticated;
`);
for (const m of ["0001_init.sql", "0002_procurement.sql", "0003_coffee.sql"])
  await db.exec(readFileSync(new URL(`../supabase/migrations/${m}`, import.meta.url), "utf8"));

const ADMIN = "00000000-0000-0000-0000-000000000001", OUTSIDER = "00000000-0000-0000-0000-000000000002";
await db.exec(`insert into auth.users values ('${ADMIN}'), ('${OUTSIDER}'); insert into admin_users values ('${ADMIN}', 'staff@example.test');`);

const as = async (role, uid, sql) => {
  await db.exec(`set request.uid = '${uid ?? ""}'; set role ${role};`);
  try { return (await db.query(sql)).rows; } finally { await db.exec("reset role;"); }
};
const denied = (role, uid, sql) => assert.rejects(as(role, uid, sql), undefined, `${role} should be refused: ${sql}`);
let n = 0;
const check = async (name, fn) => { await fn(); n++; console.log("ok  " + name); };

const cafe = `insert into cafes (cafe_name, contact_name, mobile, email, city, branches, monthly_spend, consent_at, consent_version) values ('Test','Test','+966500000000','a@example.test','riyadh',1,100,now(),'1.0') returning id`;

await check("service role can insert an intake record", async () => { assert.equal((await as("service_role", null, cafe)).length, 1); });
await as("service_role", null, "insert into storage.objects (bucket_id, name) values ('invoices','x.pdf')").catch(() => db.exec("insert into storage.objects (bucket_id, name) values ('invoices','x.pdf')"));

const tables = (await db.query("select tablename from pg_tables where schemaname='public'")).rows.map((r) => r.tablename);
await check(`every table has RLS enabled (${tables.length})`, async () => {
  const { rows } = await db.query("select relname from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='public' and relkind='r' and not relrowsecurity");
  assert.deepEqual(rows, []);
});
await check("anon is refused on every table", async () => { for (const t of tables) await denied("anon", null, `select * from ${t}`); });
await check("anon cannot insert directly", () => denied("anon", null, cafe));
await check("anon sees no files", async () => {
  // Either refused outright or zero rows.
  const rows = await as("anon", null, "select * from storage.objects").catch(() => []);
  assert.equal(rows.length, 0);
});
await check("signed-in non-staff see nothing", async () => {
  for (const t of tables.filter((t) => t !== "rate_limits")) assert.equal((await as("authenticated", OUTSIDER, `select * from ${t}`)).length, 0, t);
  assert.equal((await as("authenticated", OUTSIDER, "select * from storage.objects")).length, 0);
});
await check("signed-in non-staff cannot write", async () => { await denied("authenticated", OUTSIDER, cafe); });
await check("signed-in non-staff cannot promote themselves", () => denied("authenticated", OUTSIDER, `insert into admin_users values ('${OUTSIDER}','x')`));
await check("staff cannot add staff through the API", () => denied("authenticated", ADMIN, `insert into admin_users values ('${OUTSIDER}','x')`));
await check("staff can read leads and files", async () => {
  assert.equal((await as("authenticated", ADMIN, "select * from cafes")).length, 1);
  assert.equal((await as("authenticated", ADMIN, "select * from storage.objects")).length, 1);
});
await check("rate limiter is not callable by clients", async () => {
  await denied("anon", null, "select hit_rate_limit('k',1,60)");
  await denied("authenticated", ADMIN, "select hit_rate_limit('k',1,60)");
  await denied("authenticated", ADMIN, "select * from rate_limits");
});
await check("rate limiter counts and blocks", async () => {
  const r = [];
  for (let i = 0; i < 3; i++) r.push((await as("service_role", null, "select hit_rate_limit('k2',2,60) ok"))[0].ok);
  assert.deepEqual(r, [true, true, false]);
  await db.exec("update rate_limits set window_start = now() - interval '61 seconds' where key='k2'");
  assert.equal((await as("service_role", null, "select hit_rate_limit('k2',2,60) ok"))[0].ok, true);
});
await check("bad stage and bad mobile are rejected", async () => {
  await assert.rejects(db.query("update cafes set stage='won'"));
  await assert.rejects(db.query("update cafes set mobile='0500000000'"));
});
await check("commission amount is computed and buckets are private", async () => {
  await db.exec("insert into suppliers (company_name,contact_name,phone,email,categories,brands,coverage,delivery,moq,payment_terms,consent_at,consent_version) values ('T','T','+966110000000','a@example.test','{cups}','b','c','d','m','p',now(),'1.0')");
  const { rows } = await db.query("insert into commissions (supplier_id,period_start,period_end,base_amount,rate_pct) select id,'2026-01-01','2026-01-31',1000,2.5 from suppliers returning amount");
  assert.equal(Number(rows[0].amount), 25);
  assert.deepEqual((await db.query("select distinct public from storage.buckets")).rows, [{ public: false }]);
});
await check("deleting a café removes its requirements", async () => {
  await db.exec("insert into cafe_requirements (cafe_id,product,brand,monthly_qty,unit) select id,'cups','b',1,'carton' from cafes; delete from cafes;");
  assert.equal((await db.query("select * from cafe_requirements")).rows.length, 0);
});
const customer = `insert into customers (business_name, business_type, phone) values ('Test','restaurant','+966500000000') returning id`;
await check("service role can record a lead, its conversation and events", async () => {
  const [{ id }] = await as("service_role", null, customer);
  const [inq] = await as("service_role", null, `insert into inquiries (customer_id, channel, categories, spend_band) values ('${id}','whatsapp','{eggs,dairy}','unknown') returning id`);
  await as("service_role", null, `insert into wa_messages (inquiry_id, customer_id, direction, body, wa_id) values ('${inq.id}','${id}','in','hi','wamid.1')`);
  await as("service_role", null, `insert into events (kind, customer_id, inquiry_id, utm_campaign) values ('whatsapp_inbound','${id}','${inq.id}','c1'), ('whatsapp_click', null, null, 'c1')`);
});
await check("anon and non-staff cannot read or write the new tables", async () => {
  for (const t of ["customers", "inquiries", "wa_messages", "customer_orders", "order_items", "replenishments", "events"]) {
    await denied("anon", null, `select * from ${t}`);
    assert.equal((await as("authenticated", OUTSIDER, `select * from ${t}`)).length, 0, t);
  }
  await denied("anon", null, customer);
  await denied("authenticated", OUTSIDER, customer);
});
await check("staff manage orders and replenishment", async () => {
  const [{ id }] = await as("authenticated", ADMIN, "select id from customers limit 1");
  const [o] = await as("authenticated", ADMIN, `insert into customer_orders (customer_id, reference, delivery_date, total_sar) values ('${id}','BO-1','2026-12-10',1180) returning id`);
  await as("authenticated", ADMIN, `insert into order_items (order_id, customer_id, category, product_name, quantity, unit) values ('${o.id}','${id}','eggs','White eggs',20,'tray')`);
  await as("authenticated", ADMIN, `insert into replenishments (customer_id, category, product_name, interval_days, last_delivery) values ('${id}','eggs','White eggs',7,'2026-12-10')`);
  await as("authenticated", ADMIN, `insert into events (kind, customer_id, order_id) values ('order_confirmed','${id}','${o.id}')`);
});
await check("bad categories, units and event kinds are rejected", async () => {
  await assert.rejects(db.query("update inquiries set categories='{coffee_beans}'"));
  await assert.rejects(db.query("update order_items set unit='bag'"));
  await assert.rejects(db.query("insert into events (kind) values ('page_view')"));
});
await check("deleting a customer removes its records and keeps anonymous events", async () => {
  await db.exec("delete from customers");
  for (const t of ["inquiries", "wa_messages", "customer_orders", "order_items", "replenishments"]) assert.equal((await db.query(`select * from ${t}`)).rows.length, 0, t);
  assert.equal((await db.query("select * from events")).rows.length, 3);
  assert.equal((await db.query("select * from events where customer_id is not null")).rows.length, 0);
});
console.log(`\n${n} checks passed`);
