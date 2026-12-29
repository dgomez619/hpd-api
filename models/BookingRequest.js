const mongoose = require('mongoose');

const bookingRequestSchema = new mongoose.Schema({
  // Link to the property being requested
  propertyId: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: 'Property', 
    required: true 
  },
  
  // Guest Information
  guestName: { 
    type: String, 
    required: true,
    trim: true 
  },
  email: {
    type: String, 
    required: true,
    trim: true,
    lowercase: true
  },
  whatsapp: {
    type: String,
    trim: true,
    default: ''
  },
  
  // Reservation Details
  startDate: { 
    type: Date, 
    required: true 
  },
  endDate: { 
    type: Date, 
    required: true 
  },
  guests: { 
    type: Number, 
    required: true,
    default: 1,
    min: [1, 'Se requiere al menos 1 huésped'],
    validate: {
      // Rejects the insert/update if guests exceeds the referenced property's maxCapacity.
      // Runs on save() and on updates that opt in with { runValidators: true, context: 'query' }.
      validator: async function (value) {
        const propertyId = this.propertyId || (this.getQuery && this.getQuery().propertyId);
        if (!propertyId) return true;

        const Property = mongoose.model('Property');
        const property = await Property.findById(propertyId).select('maxCapacity');
        if (!property) return true; // Let the propertyId ref validation handle missing properties

        return value <= property.maxCapacity;
      },
      message: 'El número de huéspedes excede la capacidad máxima de la propiedad'
    }
  },
  
  // Pricing Reference (Stored at time of request in case prices change later)
  totalPrice: { 
    type: Number 
  },

  // Email notification tracking. Each email is sent at most once: the
  // timestamp is only set after a successful send. notifyError keeps the
  // last failure reason (never the payload) so a missed email is visible.
  adminNotifiedAt: { type: Date, default: null },
  guestConfirmedAt: { type: Date, default: null },
  notifyError: { type: String, default: '' },

  // Internal Management
  status: { 
    type: String, 
    enum: ['pending', 'approved', 'denied', 'cancelled'], 
    default: 'pending' 
  },
  adminNotes: { 
    type: String, 
    default: '' 
  },
  
  // Last time the request details were forwarded to the property manager
  forwardedAt: {
    type: Date,
    default: null
  },
  forwardedToName: {
    type: String,
    trim: true,
    default: ''
  },

  // Track if the admin has already reached out via WhatsApp
  isContacted: {
    type: Boolean,
    default: false
  }
}, { 
  timestamps: true // This gives you 'createdAt' (useful for the "Inbox" sorting)
});

module.exports = mongoose.model('BookingRequest', bookingRequestSchema);