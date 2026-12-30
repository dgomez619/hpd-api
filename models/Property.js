const mongoose = require('mongoose');
const { SLUG_FORMAT } = require('../utils/slug');

const propertySchema = new mongoose.Schema({
  // LOCALIZED TITLES
  title_es: { type: String, required: true },
  title_en: { type: String, required: true },

  location: { type: String, required: true },

  // LOCALIZED DESCRIPTIONS
  description_es: { type: String, required: true },
  description_en: { type: String, required: true },

  // Null when the price is not public (priceOnRequest). Routes enforce that a
  // price exists whenever priceOnRequest is false.
  pricePerNight: { type: Number, min: 0, default: null },
  // When true, the site hides pricing and asks guests to contact us instead.
  priceOnRequest: { type: Boolean, default: false },
  // Flat cleaning fee charged once per stay, set independently for each
  // property. Documents saved before this field existed read back with the
  // default, so every property always has a fee (0 = no cleaning fee).
  cleaningFee: { type: Number, min: [0, 'La tarifa de limpieza no puede ser negativa'], default: 25 },
  beds: Number,
  baths: Number,

  // Maximum number of guests this property can host at once.
  maxCapacity: {
    type: Number,
    required: true,
    default: 5,
    min: [1, 'La capacidad máxima debe ser de al menos 1 huésped'],
    validate: {
      validator: Number.isInteger,
      message: 'La capacidad máxima debe ser un número entero'
    }
  },

  // SEO-friendly, human-readable identifier for public-facing property URLs
  // (e.g. /property/comodo-hospedaje-en-naguanagua). Derived from title_es.
  //
  // PHASE C (required) — applied now that scripts/backfillPropertySlugs.js
  // has been run and verified: all existing properties have a valid slug,
  // confirmed via a read-only check against the live database (10/10
  // properties, unique index active and covering all documents).
  slug: {
    type: String,
    required: true,
    trim: true,
    lowercase: true,
    match: [SLUG_FORMAT, 'El slug solo puede contener letras minúsculas, números y guiones']
  },

  // Every slug this property has ever had, in assignment order, with the
  // current `slug` always equal to the last entry. Callers must update both
  // fields in a single atomic operation (e.g. $set slug + $addToSet
  // slugHistory in one updateOne call) so they never drift apart, and must
  // use $addToSet (not $push) so the same value is never duplicated within
  // one document's history.
  //
  // The unique index below is what actually guarantees no slug (current or
  // historical) is ever shared between two different properties, which is
  // what lets an old/renamed slug keep resolving to the right property.
  slugHistory: {
    type: [String],
    default: []
  },

  images: [String],

  // AMENITIES (Stored as IDs for the Tag System)
  // Example: ['wifi', 'pool', 'ac']
  amenities: [String],

  // LOCALIZED CATEGORY (BADGE)
  category_es: { type: String, default: 'Apartamento' },
  category_en: { type: String, default: 'Apartment' },
  
  // PROPERTY MANAGER (private). `select: false` keeps these out of every
  // query unless explicitly requested with `+field`, so the public property
  // endpoints never leak the manager's contact details.
  managerName: { type: String, trim: true, default: '', select: false },
  managerWhatsapp: { type: String, trim: true, default: '', select: false },

  externalSyncLinks: [/* ... existing logic ... */],
  blockedDates: [/* ... existing logic ... */],
  isActive: { type: Boolean, default: true },
  displayOrder: { type: Number, default: null }
}, { timestamps: true });

propertySchema.pre('validate', function validatePrice() {
  if (!this.priceOnRequest && (this.pricePerNight === null || this.pricePerNight === undefined)) {
    this.invalidate('pricePerNight', 'El precio por noche es obligatorio cuando el precio no es bajo consulta');
  }
});

// Plain (non-unique) index for fast exact-match lookups by current slug.
// Uniqueness correctness lives entirely on the slugHistory index below.
propertySchema.index({ slug: 1 });

// Unique MULTIKEY index: MongoDB indexes every array element individually,
// and the uniqueness constraint applies per-element across the WHOLE
// collection — not just within one document. This is what guarantees a slug
// value is never shared between two properties, whether it's one property's
// current slug or another property's historical one. Empty arrays (the
// default for documents with no slug yet) contribute no index entries, so
// this index is safe to create immediately without a sparse/phased rollout.
propertySchema.index({ slugHistory: 1 }, { unique: true });

// VIRTUAL: Generate the Export URL on the fly (No need to store it)
// This is the link you give to Airbnb.
propertySchema.virtual('exportUrl').get(function() {
  const baseUrl = process.env.BACKEND_URL || 'http://localhost:5001';
  return `${baseUrl}/api/export/${this._id}.ics`;
});

// VIRTUAL: Historical slugs only (excludes the current one), derived from
// slugHistory so there is a single source of truth and no risk of a
// separately-stored array drifting out of sync.
propertySchema.virtual('previousSlugs').get(function() {
  if (!Array.isArray(this.slugHistory) || this.slugHistory.length === 0) return [];
  return this.slugHistory.filter((value) => value !== this.slug);
});

// Ensure virtuals are included when converting to JSON
propertySchema.set('toJSON', { virtuals: true });

module.exports = mongoose.model('Property', propertySchema);