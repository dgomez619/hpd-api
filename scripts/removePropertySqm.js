// One-off cleanup: removes the retired `sqm` field from every Property document.
// The schema no longer defines `sqm`, so existing documents keep a leftover value
// in MongoDB until this script runs. Safe to re-run — it only touches documents
// that still have the field and changes nothing else.
//
// Usage:
//   node scripts/removePropertySqm.js --dry-run   // preview only, no writes
//   node scripts/removePropertySqm.js             // apply the change
const mongoose = require('mongoose');
require('dotenv').config();

const isDryRun = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Conectado a MongoDB. Modo: ${isDryRun ? 'DRY RUN (sin escrituras)' : 'LIVE (se aplicarán cambios)'}\n`);

  // Use the raw collection: the Property schema no longer knows about `sqm`.
  const properties = mongoose.connection.collection('properties');
  const filter = { sqm: { $exists: true } };
  const pending = await properties.countDocuments(filter);

  if (pending === 0) {
    console.log('Ninguna propiedad tiene el campo sqm. No hay nada que hacer.');
    return;
  }

  console.log(`Propiedades con el campo sqm: ${pending}`);

  if (isDryRun) {
    console.log('\nDRY RUN: no se realizaron cambios.');
    return;
  }

  const result = await properties.updateMany(filter, { $unset: { sqm: '' } });
  console.log(`\nCampo sqm eliminado de ${result.modifiedCount} propiedad(es).`);
};

run()
  .catch((err) => {
    console.error('Error al eliminar el campo sqm:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
