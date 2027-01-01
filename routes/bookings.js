const express = require('express');
const router = express.Router();
const BookingRequest = require('../models/BookingRequest');
const Property = require('../models/Property');
const auth = require('../middleware/auth'); // Your admin auth middleware
const { publicFormLimiter, honeypotGuard, turnstileGuard } = require('../middleware/antiBot');
const { notifyBookingCreated } = require('../services/emailService');

// @route   POST api/bookings
// @desc    Guest creates a new booking request
// @access  Public
router.post('/', publicFormLimiter, honeypotGuard, turnstileGuard, async (req, res) => {
  try {
    const { 
      propertyId, 
      guestName, 
      email,
      whatsapp,
      startDate, 
      endDate, 
      guests, 
      totalPrice 
    } = req.body;

    if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ msg: 'Se requiere un correo electrónico válido' });
    }

    const guestCount = Number(guests);
    if (!Number.isInteger(guestCount) || guestCount < 1) {
      return res.status(400).json({ msg: 'Se requiere un número de huéspedes válido' });
    }

    // Server-side enforcement: this is what stops a request that bypasses the UI
    // (e.g. a direct API call) from exceeding the property's maxCapacity.
    const property = await Property.findById(propertyId).select('maxCapacity priceOnRequest title_es title_en location slug');
    if (!property) {
      return res.status(404).json({ msg: 'Propiedad no encontrada' });
    }

    if (guestCount > property.maxCapacity) {
      return res.status(400).json({
        msg: `El número de huéspedes excede la capacidad máxima de ${property.maxCapacity} para esta propiedad`
      });
    }

    const newRequest = new BookingRequest({
      propertyId,
      guestName,
      email,
      whatsapp,
      startDate,
      endDate,
      guests: guestCount,
      // No total is quoted for price-on-request properties.
      totalPrice: property.priceOnRequest ? undefined : totalPrice
    });

    const savedRequest = await newRequest.save();
    res.status(201).json(savedRequest);

    // Fire-and-forget: the request is already saved and answered, and the
    // service never throws, so email problems cannot affect the guest.
    notifyBookingCreated({ booking: savedRequest, property, language: req.body.language });
  } catch (err) {
    console.error(err.message);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ msg: err.message });
    }
    res.status(500).send('Error al procesar la solicitud de reserva');
  }
});

// @route   GET api/bookings/pending-count
// @desc    Admin gets the number of pending booking requests
// @access  Private (Admin only)
router.get('/pending-count', auth, async (req, res) => {
  try {
    const count = await BookingRequest.countDocuments({ status: 'pending' });
    res.json({ count });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Error del servidor al contar mensajes pendientes');
  }
});

// @route   GET api/bookings
// @desc    Admin gets all requests for the Inbox
// @access  Private (Admin only)
router.get('/', auth, async (req, res) => {
  try {
    // .populate('propertyId', 'title_es title_en images slug') 
    // This pulls property details automatically so the Inbox looks great!
    const requests = await BookingRequest.find()
      .populate('propertyId', 'title_es title_en images slug location +managerName +managerWhatsapp')
      .sort({ createdAt: -1 });
    
    res.json(requests);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Error del servidor al obtener mensajes');
  }
});

// @route   PATCH api/bookings/:id
// @desc    Admin updates status (Approve/Deny)
// @access  Private (Admin only)
router.patch('/:id', auth, async (req, res) => {
  try {
    const { status, adminNotes } = req.body;
    const updatedRequest = await BookingRequest.findByIdAndUpdate(
      req.params.id,
      { $set: { status, adminNotes } },
      { new: true }
    );
    res.json(updatedRequest);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Error al actualizar el estado');
  }
});

// @route   POST api/bookings/:id/forwarded
// @desc    Admin records that the request was forwarded to the property manager
// @access  Private (Admin only)
router.post('/:id/forwarded', auth, async (req, res) => {
  try {
    const managerName = typeof req.body.managerName === 'string' ? req.body.managerName : '';
    const updatedRequest = await BookingRequest.findByIdAndUpdate(
      req.params.id,
      { $set: { forwardedAt: new Date(), forwardedToName: managerName } },
      { new: true, runValidators: true }
    );

    if (!updatedRequest) {
      return res.status(404).json({ message: 'Solicitud no encontrada' });
    }

    res.json(updatedRequest);
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Error al registrar el reenvío');
  }
});

// @route   DELETE api/bookings/:id
// @desc    Admin deletes a booking request
// @access  Private (Admin only)
router.delete('/:id', auth, async (req, res) => {
  try {
    const deletedRequest = await BookingRequest.findByIdAndDelete(req.params.id);

    if (!deletedRequest) {
      return res.status(404).json({ message: 'Solicitud no encontrada' });
    }

    res.json({ message: 'Solicitud eliminada correctamente' });
  } catch (err) {
    console.error(err.message);
    res.status(500).send('Error al eliminar la solicitud');
  }
});

module.exports = router;