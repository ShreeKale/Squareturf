const mongoose = require('mongoose');

/*
 * A period when a turf cannot be booked (maintenance, an event, a holiday ...).
 * Dates are YYYY-MM-DD, both included. With no times it blocks the whole day(s);
 * with startTime and endTime it blocks only those hours on each day of the range.
 * The reason is shown to customers on the turf page.
 */
const slotBlockSchema = new mongoose.Schema({
  tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  startDate: { type: String, required: true },
  endDate: { type: String, required: true },
  startTime: { type: String, default: '' },
  endTime: { type: String, default: '' },
  reason: { type: String, required: true, trim: true, maxlength: 120 },
  createdAt: { type: Date, default: Date.now }
});

slotBlockSchema.index({ tenant: 1, endDate: 1 });

module.exports = mongoose.models.SlotBlock || mongoose.model('SlotBlock', slotBlockSchema);