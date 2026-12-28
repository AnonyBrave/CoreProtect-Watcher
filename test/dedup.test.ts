/**
 * Anti-doublon des incidents : le curseur d'analyse reprend un historique (back) qui AVANCE à
 * chaque cycle au gré de l'ingestion. Un joueur dont les événements anciens se font dépasser
 * par le début du rejeu se voit re-segmenter ses fenêtres avec un premier événement différent,
 * donc une clé event_rowid différente : sans garde, chaque cycle recrée un doublon.
 * Ces tests reproduisent le glissement pour churn, TNT, grief et dupe-sol, et vérifient qu'une
 * fenêtre réellement nouvelle (jour suivant) est toujours détectée.
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB_FILE = path.join(ROOT, ".tmp-test-dedup.db");
for (const f of [DB_FILE, DB_FILE + "-wal", DB_FILE + "-shm"]) fs.rmSync(f, { force: true });
// Avant l'import : la config lit ces variables (dotenv ne remplace pas l'environnement existant).
process.env.CP_SQLITE_FILE = DB_FILE;
process.env.CP_ADMIN_TOKEN = "jeton-de-test-dedup";

const { db, cleanupChurnDuplicates } = await import("../src/db.js");
const { detectChurn, detectTnt } = await import("../src/analysis/anomaly.js");
const { detectGrief } = await import("../src/analysis/grief.js");
const { detectDupes, dupeScanCursors, setDupeScanCursors } = await import("../src/analysis/dupe.js");
const cursorMod = await import("../src/analysis/cursor.js");
const { getCursor, setCursor, maxRowid } = cursorMod;

type OverlapFn = (
  kind: string,
  uid: number,
  start: number,
  end: number,
  extraSql?: string,
  extraParams?: readonly unknown[]
) => boolean;

const insSess = db.prepare("INSERT INTO session_evt(rowid,time,uid,wid,x,y,z,action) VALUES(?,?,?,?,?,?,?,?)");
const insBlk = db.prepare("INSERT INTO blk(rowid,time,uid,wid,x,y,z,type_id,action,rolled_back) VALUES(?,?,?,?,?,?,?,?,?,?)");
const insItem = db.prepare("INSERT INTO item_evt(rowid,time,uid,wid,x,y,z,type_id,amount,action,rolled_back) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
const insChat = db.prepare("INSERT INTO chat_evt(rowid,time,uid,wid,x,y,z,msg) VALUES(?,?,?,?,?,?,?,?)");
const insPlayer = db.prepare("INSERT OR REPLACE INTO player(uid,name,is_fake,is_whitelisted) VALUES(?,?,0,0)");
const countStmt = db.prepare("SELECT COUNT(*) n FROM incident WHERE kind=? AND uid=?");
const count = (kind: string, uid: number): number => (countStmt.get(kind, uid) as { n: number }).n;

/** Événements de session d'un joueur fantôme (pas de ligne player : is_fake par défaut = 1) : font avancer le rowid max. */
function addFakeSessions(from: number, to: number, t0: number): void {
  db.transaction(() => {
    for (let r = from; r <= to; r++) insSess.run(r, t0 + (r - from) * 50, 99, 1, 0, 64, 0, 0);
  })();
}

/** Blocs inertes (non TNT, action 0) d'un joueur fantôme : font avancer le rowid max de blk. */
function addFakeBlks(from: number, to: number, t0: number): void {
  db.transaction(() => {
    for (let r = from; r <= to; r++) insBlk.run(r, t0 + (r - from), 99, 1, 0, 64, 0, 2, 0, 0);
  })();
}

test("churn : le rejeu du curseur ne recrée pas de doublon, mais détecte une vraie nouvelle fenêtre", () => {
  db.prepare("DELETE FROM incident").run();
  insPlayer.run(40, "Xelrez");
  // 40 événements (20 logins + 20 logouts alternés), rowid 1..40, temps 1000..9775.
  for (let k = 0; k < 40; k++) insSess.run(1 + k, 1000 + k * 225, 40, 1, 0, 64, 0, k % 2);
  // Activités dans les fenêtres : la déco-reco n'est comptée comme anomalie que si le joueur
  // a autre chose que des sessions (voir le test « sans autre activité »).
  insChat.run(1, 2000, 40, 1, 0, 64, 0, "salut");
  insChat.run(2, 5000, 40, 1, 0, 64, 0, "allo");
  insChat.run(3, 9000, 40, 1, 0, 64, 0, "à plus");
  insChat.run(4, 200050, 40, 1, 0, 64, 0, "coucou");

  // Cycle 1 : curseur initialisé à la position courante (comme initCursors), rejeu 200 → départ 0.
  setCursor("churn_scan_rowid", maxRowid("session_evt"));
  const r1 = detectChurn(getCursor("churn_scan_rowid"));
  assert.equal(r1.created, 1, "cycle 1 : la fenêtre de 20 logins sans construction doit créer un incident");
  assert.equal(count("anomaly", 40), 1);
  setCursor("churn_scan_rowid", maxRowid("session_evt"));

  // Ingestion : 175 événements fantômes font avancer le max sans toucher la fenêtre de 40.
  addFakeSessions(41, 215, 20000);
  // Cycle 2 : départ toujours 0 (40-200 → 0) → même segmentation → même clé → pas de doublon.
  const r2 = detectChurn(getCursor("churn_scan_rowid"));
  assert.equal(r2.created, 0, "cycle 2 : rejeu identique → dédupliqué par event_rowid");
  setCursor("churn_scan_rowid", maxRowid("session_evt"));

  // Ingestion : 30 événements fantômes de plus. Le départ du rejeu (215-200=15) dépasse
  // maintenant les 15 premiers événements de 40 : sa fenêtre re-segmentée démarre à un autre
  // événement → clé différente → C'EST LE DOUBLON (12 logins restants ≥ seuil 12).
  addFakeSessions(216, 245, 30000);
  const r3 = detectChurn(getCursor("churn_scan_rowid"));
  assert.equal(r3.created, 0, "cycle 3 : la fenêtre re-segmentée chevauche l'incident existant → pas de doublon");
  assert.equal(count("anomaly", 40), 1, "un seul incident churn pour ce joueur");
  setCursor("churn_scan_rowid", maxRowid("session_evt"));

  // Vraie nouvelle fenêtre : jour suivant (200000+), 24 logins, aucun chevauchement → doit être détectée.
  addFakeSessions(246, 495, 40000);
  for (let k = 0; k < 48; k++) insSess.run(496 + k, 200000 + k * 225, 40, 1, 0, 64, 0, k % 2);
  const r4 = detectChurn(getCursor("churn_scan_rowid"));
  assert.equal(r4.created, 1, "cycle 4 : une fenêtre non chevauchante doit créer un incident");
  assert.equal(count("anomaly", 40), 2);
});

test("tnt : le glissement du curseur ne recrée pas de doublon par zone", () => {
  db.prepare("DELETE FROM incident").run();
  db.prepare("DELETE FROM home_cluster").run();
  insPlayer.run(41, "Tntman");
  insPlayer.run(1, "Victime");
  db.prepare("INSERT OR REPLACE INTO material(id,name) VALUES(1,'minecraft:tnt')").run();
  db.prepare("INSERT OR REPLACE INTO material(id,name) VALUES(2,'minecraft:stone')").run();
  // Cluster de la victime couvrant x[0,31] z[0,31].
  db.prepare(
    `INSERT INTO home_cluster(uid,wid,cx0,cz0,cx1,cz1,blocks_placed,distinct_types,kind)
     VALUES(1,1,0,0,1,1,100,5,'house')`
  ).run();
  // 5 TNT posés par 41 dans la zone de 1, rowid 1..5, temps 1000..1120.
  for (let k = 0; k < 5; k++) insBlk.run(1 + k, 1000 + k * 30, 41, 1, 5, 64, 5, 1, 0, 0);

  setCursor("tnt_scan_rowid", maxRowid("blk"));
  const r1 = detectTnt(getCursor("tnt_scan_rowid", 5000));
  assert.equal(r1.created, 1, "cycle 1 : 5 TNT dans la zone d'autrui → un incident");
  assert.equal(count("anomaly", 41), 1);
  setCursor("tnt_scan_rowid", maxRowid("blk"));

  // 4996 blocs inertes : le max dépasse 5000, le rejeu (5000) va entamer le groupe.
  addFakeBlks(6, 5001, 2000);
  // Cycle 2 : curseur stocké 5 → départ 0 → relecture complète → même clé → pas de doublon.
  const r2 = detectTnt(getCursor("tnt_scan_rowid", 5000));
  assert.equal(r2.created, 0);
  setCursor("tnt_scan_rowid", maxRowid("blk"));

  // Cycle 3 : départ = 5001-5000 = 1 → il ne reste que les TNT rowid 2..5 (4 ≥ seuil 4) →
  // fenêtre [1030,1120] avec un premier événement différent → doublon sans garde.
  const r3 = detectTnt(getCursor("tnt_scan_rowid", 5000));
  assert.equal(r3.created, 0, "cycle 3 : la zone re-détectée chevauche l'incident existant → pas de doublon");
  assert.equal(count("anomaly", 41), 1, "un seul incident TNT pour ce joueur");
});

test("grief : le glissement du curseur ne recrée pas de doublon de salve", () => {
  db.prepare("DELETE FROM incident").run();
  db.prepare("DELETE FROM home_cluster").run();
  insPlayer.run(42, "Casseur");
  insPlayer.run(1, "Victime");
  db.prepare("INSERT OR REPLACE INTO material(id,name) VALUES(3,'minecraft:dirt')").run();
  // Cluster de la victime couvrant x[32,63] z[32,63].
  db.prepare(
    `INSERT INTO home_cluster(uid,wid,cx0,cz0,cx1,cz1,blocks_placed,distinct_types,kind)
     VALUES(1,1,2,2,3,3,100,5,'house')`
  ).run();
  // 10 casses dans la zone de 1, rowid 6000..6009, temps 30000..30540 (intervalles 60 s < 300).
  for (let k = 0; k < 10; k++) insBlk.run(6000 + k, 30000 + k * 60, 42, 1, 40, 64, 40, 3, 1, 0);

  // Cycle 1 : curseur à la position courante (6009), rejeu 2000 → départ 4009 → salve complète.
  setCursor("grief_scan_rowid", maxRowid("blk"));
  const r1 = detectGrief(getCursor("grief_scan_rowid", 2000));
  assert.equal(r1.created, 1, "cycle 1 : 10 blocs cassés dans la zone d'autrui → un incident");
  assert.equal(count("grief", 42), 1);
  setCursor("grief_scan_rowid", maxRowid("blk"));

  // Ingestion : 1992 blocs inertes font avancer le max au-delà de 8000.
  addFakeBlks(6010, 8001, 40000);
  // Cycle 2 : départ 4009 → relecture complète → même clé → pas de doublon.
  const r2 = detectGrief(getCursor("grief_scan_rowid", 2000));
  assert.equal(r2.created, 0);
  setCursor("grief_scan_rowid", maxRowid("blk"));

  // Cycle 3 : départ = 8001-2000 = 6001 → salve tronquée 6002..6009 (8 ≥ seuil 8) →
  // premier événement différent → doublon sans garde.
  const r3 = detectGrief(getCursor("grief_scan_rowid", 2000));
  assert.equal(r3.created, 0, "cycle 3 : la salve re-détectée chevauche l'incident existant → pas de doublon");
  assert.equal(count("grief", 42), 1, "un seul incident grief pour ce joueur");
});

test("dupe sol : le glissement du curseur ne recrée pas de doublon de fenêtre", () => {
  db.prepare("DELETE FROM incident").run();
  insPlayer.run(77, "Ramasseur");
  db.prepare("INSERT OR REPLACE INTO material(id,name) VALUES(10,'minecraft:diamond')").run();
  // 10 ramassages de 64 diamants, rowid 1..10, temps 50000..50540 (intervalles < fenêtre 3600).
  for (let k = 0; k < 10; k++) insItem.run(1 + k, 50000 + k * 60, 77, 1, 0, 64, 0, 10, 64, 1, 0);

  setCursor("dupe_item_rowid", maxRowid("item_evt"));
  setCursor("dupe_blk_rowid", maxRowid("blk"));
  const [bf1, itf1] = dupeScanCursors();
  detectDupes(bf1, itf1);
  assert.equal(count("dupe", 77), 1, "cycle 1 : surplus de ramassages sans source → un incident");
  setDupeScanCursors(maxRowid("blk"), maxRowid("item_evt"));

  // 2995 dépôts fantômes (action 0 : surplus négatif, aucun incident) font avancer le max d'items.
  db.transaction(() => {
    for (let r = 11; r <= 3005; r++) insItem.run(r, 60000 + (r - 11), 99, 1, 0, 64, 0, 10, 64, 0, 0);
  })();
  // Cycle 2 : départ 0 (10-3000) → relecture complète → même clé → pas de doublon.
  const [bf2, itf2] = dupeScanCursors();
  detectDupes(bf2, itf2);
  setDupeScanCursors(maxRowid("blk"), maxRowid("item_evt"));

  // Cycle 3 : départ = 3005-3000 = 5 → fenêtre tronquée 6..10 (5 ramassages = 320 ≥ 64) →
  // premier événement différent → doublon sans garde.
  const [bf3, itf3] = dupeScanCursors();
  detectDupes(bf3, itf3);
  assert.equal(count("dupe", 77), 1, "un seul incident dupe-sol pour ce joueur");
});

test("churn déco-reco : sans autre activité pas d'anomalie ; chaque canal d'activité compte", () => {
  db.prepare("DELETE FROM incident").run();
  const base = maxRowid("session_evt");
  const seedSessions = (uid: number, t0: number, rowidBase: number): void => {
    insPlayer.run(uid, `Joueur${uid}`);
    // 26 événements : 13 logins (k pair) + 13 logouts, intervalles 100 s.
    for (let k = 0; k < 26; k++) insSess.run(rowidBase + k, t0 + k * 100, uid, 1, 0, 64, 0, k % 2);
  };
  seedSessions(80, 400000, base + 1);   // inerte : aucune autre activité
  seedSessions(81, 410000, base + 27);  // chat
  seedSessions(82, 420000, base + 53);  // ramassage d'objets
  seedSessions(83, 430000, base + 79);  // interaction conteneur
  seedSessions(84, 440000, base + 105); // interaction blocs (porte…)
  insChat.run(maxRowid("chat_evt") + 1, 410050, 81, 1, 0, 64, 0, "coucou");
  insItem.run(maxRowid("item_evt") + 1, 420050, 82, 1, 0, 64, 0, 1, 1, 1, 0);
  db.prepare(
    "INSERT INTO container_evt(rowid,time,uid,wid,x,y,z,item_id,amount,action,rolled_back) VALUES(1,430050,83,1,0,64,0,1,1,0,0)"
  ).run();
  insBlk.run(maxRowid("blk") + 1, 440050, 84, 1, 0, 64, 0, 3, 2, 0);

  setCursor("churn_scan_rowid", maxRowid("session_evt"));
  const r = detectChurn(getCursor("churn_scan_rowid"));
  assert.equal(count("anomaly", 80), 0, "déco-reco inerte (aucune autre activité) : pas d'anomalie");
  assert.equal(count("anomaly", 81), 1, "chat dans la fenêtre : anomalie déco-reco");
  assert.equal(count("anomaly", 82), 1, "ramassage d'objets : anomalie déco-reco");
  assert.equal(count("anomaly", 83), 1, "interaction conteneur : anomalie déco-reco");
  assert.equal(count("anomaly", 84), 1, "interaction blocs (porte…) : anomalie déco-reco");
  assert.ok(r.skipped.no_activity >= 1, "la fenêtre inerte est comptée dans skipped.no_activity");
  const ev = JSON.parse((db.prepare("SELECT evidence_json e FROM incident WHERE uid=81").get() as { e: string }).e);
  assert.equal(ev.chat_messages, 1, "les activités sont détaillées dans la preuve");
});

test("hasOverlappingIncident : chevauchement strict et discriminants", () => {
  const h = (cursorMod as Record<string, unknown>).hasOverlappingIncident as OverlapFn | undefined;
  assert.equal(typeof h, "function", "hasOverlappingIncident doit être exporté depuis cursor.ts");
  db.prepare("DELETE FROM incident").run();
  db.prepare(
    `INSERT INTO incident(kind,severity,uid,window_start,window_end,evidence_json,status,created_at,container_key)
     VALUES('theft',50,5,100,200,'{}','new',0,'k1')`
  ).run();
  const fn = h as OverlapFn;
  assert.equal(fn("theft", 5, 150, 300, "container_key=?", ["k1"]), true, "chevauchement partiel");
  assert.equal(fn("theft", 5, 100, 150, "container_key=?", ["k1"]), true, "inclus dans l'existant");
  assert.equal(fn("theft", 5, 200, 300, "container_key=?", ["k1"]), false, "adjacence = pas de chevauchement");
  assert.equal(fn("theft", 5, 50, 90, "container_key=?", ["k1"]), false, "totalement avant");
  assert.equal(fn("theft", 6, 150, 300, "container_key=?", ["k1"]), false, "autre uid");
  assert.equal(fn("dupe", 5, 150, 300, "container_key=?", ["k1"]), false, "autre kind");
  assert.equal(fn("theft", 5, 150, 300, "container_key=?", ["k2"]), false, "autre conteneur (discriminant)");
});

test("nettoyage unique : les doublons churn existants passent en « deleted », le plus ancien est gardé", () => {
  db.prepare("DELETE FROM incident").run();
  const ins = db.prepare(
    `INSERT INTO incident(kind,severity,uid,victim_uid,flag,test,window_start,window_end,evidence_json,status,created_at)
     VALUES('anomaly',50,?,?,?,0,?,?, '{}','new',?)`
  );
  // created_at 1..7 sert de marqueur unique (les autres tests utilisent Date.now()).
  // uid 40 : chaîne de chevauchement + fenêtre séparée + TNT + signalé « bug ».
  ins.run(40, null, null, 1000, 2000, 1);     // le plus ancien → gardé
  ins.run(40, null, null, 1500, 2500, 2);     // chevauche 1 → deleted
  ins.run(40, null, null, 100000, 101000, 3); // pas de chevauchement → gardé
  ins.run(40, 7, null, 1500, 2500, 4);        // TNT (victime) → non concerné
  ins.run(40, null, "bug", 1500, 2500, 5);    // signalé « bug » en doublon → deleted aussi
  // uid 41 : un réel (test=0) face à un aîné simulation (test=1) → le réel est gardé.
  ins.run(41, null, null, 1500, 2500, 6);
  db.prepare("UPDATE incident SET test=1 WHERE created_at=6").run(); // devient une simulation
  ins.run(41, null, null, 1500, 2500, 7);     // aîné test=1 ignoré → gardé
  const n = cleanupChurnDuplicates();
  assert.equal(n, 2, "seuls les deux doublons réels (created_at 2 et 5) sont marqués");
  const st = db.prepare("SELECT created_at ca,status,test FROM incident WHERE created_at <= 7 ORDER BY created_at").all() as
    { ca: number; status: string; test: number }[];
  const byCa = new Map(st.map((r) => [r.ca, r]));
  assert.equal(byCa.get(1)!.status, "new", "le plus ancien est gardé");
  assert.equal(byCa.get(2)!.status, "deleted", "doublon réel → deleted");
  assert.equal(byCa.get(3)!.status, "new", "fenêtre non chevauchante → gardée");
  assert.equal(byCa.get(4)!.status, "new", "TNT (victime) non concerné");
  assert.equal(byCa.get(5)!.status, "deleted", "doublon signalé « bug » → deleted aussi");
  assert.equal(byCa.get(6)!.status, "new", "simulation test=1 jamais touchée");
  assert.equal(byCa.get(7)!.status, "new", "réel face à un aîné test=1 → gardé");
});

test.after(() => {
  db.close();
  for (const f of [DB_FILE, DB_FILE + "-wal", DB_FILE + "-shm"]) fs.rmSync(f, { force: true });
});