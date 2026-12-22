// The entry of dist/node.mjs (npm run build:node): `node dist/node.mjs
// migrate` brings the database up to date and stops, `node dist/node.mjs` serves.
import { migrateDatabase, openDatabase, start } from './node';

if (process.argv[2] === 'migrate') {
  const db = openDatabase(process.env);
  const { fresh, applied } = migrateDatabase(process.env, db);
  console.log(fresh ? 'Fresh database: schema applied' : applied.length ? `Applied: ${applied.join(', ')}` : 'Up to date');
  db.raw.close();
} else start();
