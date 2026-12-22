// Liste les incidents signalés « bug » ou « faux positif » (lecture seule).
// Usage : node scripts/list-flags.mjs [chemin-db]   (défaut : data/coreprotect-watcher.db)
import Database from "better-sqlite3";

const dbFile = process.argv[2] ?? "data/coreprotect-watcher.db";
const db = new Database(dbFile, { readonly: true, fileMustExist: true });

// Base non migrée (colonne absente) : rien à lister, message clair.
const migrated = db.prepare("PRAGMA table_info(incident)").all().some((c) => c.name === "flag");
if (!migrated) {
  console.log(JSON.stringify([]));
  console.error("note : colonne flag absente — base non migrée (lancer l'application une fois pour migrer)");
  process.exit(0);
}

const rows = db
  .prepare(
    `SELECT i.id, i.kind, i.severity, i.status, i.flag, i.note, i.created_at, p.name AS actor, v.name AS victim
     FROM incident i
     LEFT JOIN player p ON p.uid = i.uid
     LEFT JOIN player v ON v.uid = i.victim_uid
     WHERE i.flag IS NOT NULL
     ORDER BY i.created_at DESC`
  )
  .all();

console.log(JSON.stringify(rows, null, 2));