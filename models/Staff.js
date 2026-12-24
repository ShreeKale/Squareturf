/*
 * A staff member of one turf. Staff sign in on the normal Log in page with their own email and password.
 * They never get the owner's password: the owner decides what each person may do (permissions).
 * Kept in its own collection, so the User model does not change.
 */
const mongoose = require('mongoose');

const staffSchema = new mongoose.Schema({
  tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }, // the owner account this staff member works under
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  phone: { type: String, trim: true, default: '' },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['manager', 'frontdesk', 'viewer', 'custom'], default: 'custom' },
  permissions: { type: [String], default: [] },
  active: { type: Boolean, default: true },
  lastLoginAt: { type: Date, default: null },
  passwordChangedAt: { type: Date, default: null }, // sessions that started before this are signed out
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Staff', staffSchema);