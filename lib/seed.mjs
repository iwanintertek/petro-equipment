import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCalibrationSpreadsheet } from './csvParser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const rawCsvPath = path.join(__dirname, 'raw_calibration.csv');

export function getDataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data');
}

export function seedDatabase() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'calibration-db.json');
  const csvText = fs.readFileSync(rawCsvPath, 'utf8');
  const db = parseCalibrationSpreadsheet(csvText);
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
  return db;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = seedDatabase();
  console.log(`Seeded ${db.equipment.length} equipment records and ${db.history.length} initial history entries.`);
}
