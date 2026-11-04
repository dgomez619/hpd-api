// One-off migration: backfills a unique `slug` (and `slugHistory`) for every
// Property that doesn't have one yet. Safe to re-run — it only ever touches
// properties where `slug` is missing/empty, and only ever writes the slug
// fields (no other property data is modified).
//
// Usage:
//   node scripts/backfillPropertySlugs.js --dry-run   // preview only, no writes
//   node scripts/backfillPropertySlugs.js             // apply the changes
//
// (DRY_RUN=true as an env var works the same as --dry-run, for parity with
// this project's other scripts such as seedAdmin.js.)
const mongoose = require('mongoose');
require('dotenv').config();

const Property = require('../models/Property');
const { slugify, generateUniqueSlug, generateAndAssignUniqueSlug } = require('../utils/slug');

const isDryRun = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';

const MISSING_SLUG_FILTER = {
  $or: [
    { slug: { $exists: false } },
    { slug: null },
    { slug: '' }
  ]
};

const formatRow = ({ id, title, slug, collision }) => {
  const collisionNote = collision ? '  (duplicate title — disambiguated)' : '';
  return `  ${id}  "${title}"  ->  ${slug}${collisionNote}`;
};

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Conectado a MongoDB. Modo: ${isDryRun ? 'DRY RUN (sin escrituras)' : 'LIVE (se aplicarán cambios)'}\n`);

  const properties = await Property.find(MISSING_SLUG_FILTER).select('_id title_es title_en slug');

  if (properties.length === 0) {
    console.log('Ninguna propiedad requiere un slug. No hay nada que hacer.');
    await mongoose.disconnect();
    process.exit(0);
    return;
  }

  console.log(`Se encontraron ${properties.length} propiedades sin slug.\n`);

  const results = [];
  // Tracks slugs claimed earlier in THIS run so the dry-run correctly
  // simulates disambiguation between duplicate titles in the same batch
  // (a live run would already see these via the DB, since each write commits
  // before the next property is processed).
  const reservedInMemory = new Set();

  for (const property of properties) {
    const baseText = property.title_es || property.title_en || `propiedad-${property._id}`;
    const expectedBaseSlug = slugify(baseText);

    let finalSlug;
    if (isDryRun) {
      // eslint-disable-next-line no-await-in-loop
      finalSlug = await generateUniqueSlug(Property, baseText, {
        excludeId: property._id, // reusing this property's OWN prior slug (if any) is not a conflict
        reserved: reservedInMemory
      });
      reservedInMemory.add(finalSlug);
    } else {
      // eslint-disable-next-line no-await-in-loop
      finalSlug = await generateAndAssignUniqueSlug(Property, {
        propertyId: property._id,
        baseText,
        excludeId: property._id
      });
    }

    results.push({
      id: property._id.toString(),
      title: baseText,
      slug: finalSlug,
      collision: finalSlug !== expectedBaseSlug
    });
  }

  console.log('Resultado propuesto:' + (isDryRun ? ' (vista previa — nada se ha guardado)' : ''));
  results.forEach((row) => console.log(formatRow(row)));

  const collisions = results.filter((row) => row.collision);
  if (collisions.length > 0) {
    console.log(`\n⚠️  ${collisions.length} slug(s) requirieron un sufijo para evitar duplicados. Revísalos arriba.`);
  }

  if (isDryRun) {
    console.log('\nDRY RUN completado — no se escribió ningún cambio.');
    console.log('Vuelve a ejecutar el script sin --dry-run para aplicar estos cambios.');
    await mongoose.disconnect();
    process.exit(0);
    return;
  }

  const remaining = await Property.countDocuments(MISSING_SLUG_FILTER);
  console.log(`\nMigración completada. Propiedades que aún no tienen slug: ${remaining}`);

  if (remaining === 0) {
    console.log('✅ Todas las propiedades tienen slug. Es seguro continuar con la Fase C (slug requerido + índice no disperso) tras tu confirmación.');
  } else {
    console.log('⚠️  Aún quedan propiedades sin slug. Investiga antes de continuar con la Fase C.');
  }

  await mongoose.disconnect();
  process.exit(remaining === 0 ? 0 : 1);
};

run().catch((err) => {
  console.error('❌ Error ejecutando la migración de slugs:', err);
  process.exit(1);
});
