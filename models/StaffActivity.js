/* One line per thing a staff member did (log in, confirm, cancel, mark paid, add a booking ...). */
const mongoose = require('mongoose');

const staffActivitySchema = new mongoose.Schema({
  tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  staff: { type: mongoose.Schema.Types.ObjectId, ref: 'Staff', default: null },
  staffName: { type: String, default: '' }, // kept so the history still reads well after a staff member is removed
  action: { type: String, required: true },
  label: { type: String, required: true },
  detail: { type: String, default: '' },
  ip: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
});

staffActivitySchema.index({ tenant: 1, createdAt: -1 });
staffActivitySchema.index({ tenant: 1, staff: 1, createdAt: -1 });
/* Keep a year of history */
staffActivitySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 365 });

module.exports = mongoose.model('StaffActivity', staffActivitySchema);