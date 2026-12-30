const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const Property = require('../models/Property');
const { parseISO, areIntervalsOverlapping } = require('date-fns');
const {
  findPropertyBySlugOrId,
  createPropertyWithUniqueSlug,
  resolveSlugUpdate,
  SlugConflictError,
  InvalidSlugFormatError
} = require('../utils/slug');

const sortPropertiesForDisplay = (list) => {
  return [...list].sort((a, b) => {
    const aOrder = typeof a.displayOrder === 'number' ? a.displayOrder : Number.MAX_SAFE_INTEGER;
    const bOrder = typeof b.displayOrder === 'number' ? b.displayOrder : Number.MAX_SAFE_INTEGER;

    if (aOrder !== bOrder) return aOrder - bOrder;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
};


// Resolves the effective pricing for a create/update. `current` is the stored
// property (or {} on create). Returns { error } when a public price is required
// but missing, otherwise { fields } to merge into the write (empty when the
// request does not touch pricing). Price-on-request properties never keep a
// price, so it cannot leak through the public API.
const resolvePricing = (body, current = {}) => {
  const touchesPricing = 'priceOnRequest' in body || 'pricePerNight' in body;
  const priceOnRequest = 'priceOnRequest' in body ? body.priceOnRequest === true : current.priceOnRequest === true;

  if (priceOnRequest) {
    return { fields: touchesPricing ? { priceOnRequest: true, pricePerNight: null } : {} };
  }

  const rawPrice = 'pricePerNight' in body ? body.pricePerNight : current.pricePerNight;
  const price = rawPrice === null || rawPrice === undefined || rawPrice === '' ? NaN : Number(rawPrice);
  if (!Number.isFinite(price) || price < 0) {
    return { error: 'El precio por noche es obligatorio cuando el precio no es bajo consulta' };
  }

  return { fields: touchesPricing ? { priceOnRequest: false, pricePerNight: price } : {} };
};

// Resolves the cleaning fee for a create/update. Returns { error } for an
// invalid amount, otherwise { fields } to merge into the write (empty when the
// request does not touch the fee). A blank value resets it to the default.
const resolveCleaningFee = (body) => {
  if (!('cleaningFee' in body)) return { fields: {} };

  const raw = body.cleaningFee;
  if (raw === null || raw === undefined || raw === '') {
    return { fields: { cleaningFee: Property.schema.path('cleaningFee').defaultValue } };
  }

  const fee = Number(raw);
  if (!Number.isFinite(fee) || fee < 0) {
    return { error: 'La tarifa de limpieza debe ser un número mayor o igual a 0' };
  }

  return { fields: { cleaningFee: Math.round(fee * 100) / 100 } };
};

// @route   GET api/properties
// @desc    Get all properties (Public)
router.get('/', async (req, res) => {
  try {
    const properties = await Property.find();
    res.json(sortPropertiesForDisplay(properties));
  } catch (err) {
    console.error("Error en GET /:", err.message);
    res.status(500).json({ msg: 'Error del servidor al obtener propiedades' });
  }
});

// @route   PATCH api/properties/reorder
// @desc    Persist manual order for properties
router.patch('/reorder', auth, async (req, res) => {
  try {
    const { orderedIds } = req.body;

    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ msg: 'orderedIds debe ser un arreglo no vacío' });
    }

    const bulkOps = orderedIds.map((id, index) => ({
      updateOne: {
        filter: { _id: id },
        update: { $set: { displayOrder: index + 1 } }
      }
    }));

    await Property.bulkWrite(bulkOps, { ordered: true });

    const properties = await Property.find();
    res.json(sortPropertiesForDisplay(properties));
  } catch (err) {
    console.error('Error en PATCH /reorder:', err.message);
    res.status(500).json({ msg: 'Error del servidor al reordenar propiedades' });
  }
});

// @route   POST api/properties/:id/availability
// @desc    Advisory availability check; inquiries remain allowed regardless of the result
router.post('/:id/availability', async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    if (!startDate || !endDate) {
      return res.status(400).json({ msg: 'Rango de fechas inválido' });
    }

    const start = parseISO(startDate);
    const end = parseISO(endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start < today || end <= start) {
      return res.status(400).json({ msg: 'Rango de fechas inválido' });
    }

    const property = await Property.findById(req.params.id).select('blockedDates');
    if (!property) {
      return res.status(404).json({ msg: 'Propiedad no encontrada' });
    }

    // Stays use [check-in, check-out), so adjacent stays do not overlap.
    const conflicts = property.blockedDates.filter((block) => {
      const blockStart = new Date(block.startDate);
      const blockEnd = new Date(block.endDate);
      return start < blockEnd && end > blockStart;
    });

    res.json({ mayBeUnavailable: conflicts.length > 0 });
  } catch (err) {
    console.error('Error en POST /availability:', err.message);
    res.status(500).json({ msg: 'Error del servidor al consultar disponibilidad' });
  }
});

// @route   GET api/properties/:id/manager
// @desc    Private manager contact for a property (never part of public payloads)
// @access  Private (Admin only)
router.get('/:id/manager', auth, async (req, res) => {
  try {
    const property = await Property.findById(req.params.id).select('+managerName +managerWhatsapp');
    if (!property) return res.status(404).json({ msg: 'Propiedad no encontrada' });

    res.json({ managerName: property.managerName || '', managerWhatsapp: property.managerWhatsapp || '' });
  } catch (err) {
    if (err.kind === 'ObjectId') return res.status(404).json({ msg: 'ID inválido' });
    res.status(500).send('Error del servidor');
  }
});

// @route   GET api/properties/:id
// @desc    Public property detail lookup. `:id` may be the property's
//          current slug, a historical slug (from a prior rename), or a
//          legacy MongoDB ObjectId — all three keep resolving so no
//          previously shared/bookmarked link ever breaks.
router.get('/:id', async (req, res) => {
  try {
    const { property } = await findPropertyBySlugOrId(Property, req.params.id);

    if (!property) {
      return res.status(404).json({ msg: 'Propiedad no encontrada' });
    }

// Clean up expired blocks to keep the database light and fast
    // Now 'property' is defined because we just found it in the DB!
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    property.blockedDates = property.blockedDates.filter(block => {
        return new Date(block.endDate) >= today;
    });

    // Save the "cleaned" version back to the database automatically
    await property.save();

    res.json(property);
  } catch (err) {
    if (err.kind === 'ObjectId') return res.status(404).json({ msg: 'ID inválido' });
    res.status(500).send('Error del servidor');
  }
});

// @route   POST api/properties
router.post('/', auth, async (req, res) => {
  const { title_es, title_en, location, description_es, description_en, beds, baths, maxCapacity, images, amenities, category_es, category_en, externalSyncLinks, slug, managerName, managerWhatsapp } = req.body;
  try {
    const pricing = resolvePricing({ priceOnRequest: req.body.priceOnRequest, pricePerNight: req.body.pricePerNight });
    if (pricing.error) return res.status(400).json({ msg: pricing.error });
    const cleaning = resolveCleaningFee(req.body);
    if (cleaning.error) return res.status(400).json({ msg: cleaning.error });

    const lastProperty = await Property.findOne({ displayOrder: { $ne: null } }).sort({ displayOrder: -1 }).select('displayOrder');
    const nextDisplayOrder = lastProperty?.displayOrder ? lastProperty.displayOrder + 1 : 1;

    // createPropertyWithUniqueSlug derives a slug from title_es when none is
    // given, or validates/reserves an explicit one (admin-edited) — either
    // way it guarantees the new property is saved with a unique slug.
    const property = await createPropertyWithUniqueSlug(Property, {
      title_es, title_en, location, description_es, description_en, ...pricing.fields, ...cleaning.fields, beds, baths, maxCapacity, images, amenities, category_es, category_en, externalSyncLinks, slug, managerName, managerWhatsapp,
      displayOrder: nextDisplayOrder
    });
    res.json(property);
  } catch (err) {
    if (err instanceof SlugConflictError) {
      return res.status(409).json({ msg: `El slug "${err.slug}" ya está en uso. Por favor elige otro.` });
    }
    if (err instanceof InvalidSlugFormatError) {
      return res.status(400).json({ msg: err.message });
    }
    console.error('Error en POST /properties:', err.message);
    const status = err.name === 'ValidationError' ? 400 : 500;
    res.status(status).json({ msg: 'Error al guardar la propiedad', detail: err.message });
  }
})

// @route   PUT api/properties/:id
router.put('/:id', auth, async (req, res) => {
  try {
    // slug/slugHistory are never blindly passed through the generic $set —
    // a slug change is detected and applied atomically (with the old slug
    // archived into slugHistory) so the two fields can never drift apart,
    // and slugHistory itself can never be overwritten by a stray client payload.
    const { slug: requestedSlug, slugHistory: _ignoredSlugHistory, _id, createdAt, updatedAt, ...restBody } = req.body;

    const existing = await Property.findById(req.params.id).select('slug pricePerNight priceOnRequest');
    if (!existing) return res.status(404).json({ msg: 'Propiedad no encontrada' });

    const pricing = resolvePricing(restBody, existing);
    if (pricing.error) return res.status(400).json({ msg: pricing.error });
    Object.assign(restBody, pricing.fields);

    const cleaning = resolveCleaningFee(restBody);
    if (cleaning.error) return res.status(400).json({ msg: cleaning.error });
    Object.assign(restBody, cleaning.fields);

    const newSlug = await resolveSlugUpdate(Property, {
      propertyId: existing._id,
      currentSlug: existing.slug,
      requestedSlug
    });

    const update = { $set: restBody };
    if (newSlug) {
      update.$set.slug = newSlug;
      update.$addToSet = { slugHistory: newSlug };
    }

    // We use findByIdAndUpdate to handle everything in one go, including new sync links
    // runValidators ensures schema rules (e.g. maxCapacity min/integer) are enforced on updates too
    const property = await Property.findByIdAndUpdate(
      req.params.id,
      update,
      { new: true, runValidators: true }
    );
    if (!property) return res.status(404).json({ msg: 'Propiedad no encontrada' });
    res.json(property);
  } catch (err) {
    if (err instanceof SlugConflictError) {
      return res.status(409).json({ msg: `El slug "${err.slug}" ya está en uso. Por favor elige otro.` });
    }
    if (err instanceof InvalidSlugFormatError) {
      return res.status(400).json({ msg: err.message });
    }
    if (err && err.code === 11000) {
      // Lost a race between our pre-check and the write itself.
      return res.status(409).json({ msg: 'El slug ya está en uso. Por favor elige otro.' });
    }
    console.error('Error en PUT /properties:', err.message);
    const status = err.name === 'ValidationError' ? 400 : 500;
    res.status(status).json({ msg: 'Error al actualizar la propiedad', detail: err.message });
  }
});

// @route   POST api/properties/:id/block
// @desc    Add a manual date block
router.post('/:id/block', auth, async (req, res) => {
    try {
        const { startDate, endDate, source } = req.body;
        const property = await Property.findById(req.params.id);

        if (!property) return res.status(404).json({ msg: "Propiedad no encontrada" });

        const newInterval = {
            start: parseISO(startDate),
            end: parseISO(endDate)
        };

        const hasConflict = property.blockedDates.some(existingBlock => {
            const existingInterval = {
                start: new Date(existingBlock.startDate),
                end: new Date(existingBlock.endDate)
            };
            return areIntervalsOverlapping(newInterval, existingInterval, { inclusive: true });
        });

        if (hasConflict) {
            return res.status(400).json({ msg: "Conflicto de fechas: Este periodo ya está ocupado." });
        }

        property.blockedDates.push({
            startDate: newInterval.start,
            endDate: newInterval.end,
            source: source || 'Manual'
        });

        await property.save();
        res.json({ msg: "Bloqueo exitoso", property });
    } catch (err) {
        res.status(500).json({ msg: "Error interno del servidor" });
    }
});

// @route   DELETE api/properties/:id/block/:blockId
// @desc    Remove a specific date block
router.delete('/:id/block/:blockId', auth, async (req, res) => {
    try {
        const property = await Property.findById(req.params.id);
        if (!property) return res.status(404).json({ msg: "Propiedad no encontrada" });
        
        property.blockedDates = property.blockedDates.filter(
            block => block._id.toString() !== req.params.blockId
        );

        await property.save();
        res.json({ msg: "Bloqueo eliminado" });
    } catch (err) {
        res.status(500).json({ msg: "Error al eliminar bloqueo" });
    }
});

// @route   DELETE api/properties/:id
// @desc    Permanently delete a property
router.delete('/:id', auth, async (req, res) => {
  try {
    const property = await Property.findById(req.params.id);
    if (!property) return res.status(404).json({ msg: 'Propiedad no encontrada' });

    await property.deleteOne();
    res.json({ msg: 'Propiedad eliminada permanentemente' });
  } catch (err) {
    if (err.kind === 'ObjectId') return res.status(404).json({ msg: 'ID no válido' });
    res.status(500).send('Error del servidor');
  }
});

module.exports = router;