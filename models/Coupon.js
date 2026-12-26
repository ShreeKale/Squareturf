const mongoose = require('mongoose');

/*
 * A discount code a turf owner creates.
 *   type 'percent': value is 1-100, maxDiscount (optional) caps the rupee amount
 *   type 'fixed':   value is a rupee amount taken off the booking
 * Dates are India-local "YYYY-MM-DD" strings, like the booking dates. The expiry day itself is still valid.
 */
const couponSchema = new mongoose.Schema(
  {
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
    code: { type: String, required: true, uppercase: true, trim: true },
    title: { type: String, trim: true, maxlength: 60, default: '' },
    description: { type: String, trim: true, maxlength: 140, default: '' },
    type: { type: String, enum: ['percent', 'fixed'], required: true },
    value: { type: Number, required: true, min: 1 },
    maxDiscount: { type: Number, min: 0, default: 0 }, // percent coupons only, 0 = no cap
    minAmount: { type: Number, min: 0, default: 0 }, // minimum booking amount before discount
    validFrom: { type: String, default: '' },
    expiresAt: { type: String, default: '' },
    usageLimit: { type: Number, min: 0, default: 0 }, // total uses, 0 = unlimited
    perCustomerLimit: { type: Number, min: 0, default: 0 }, // uses per phone number, 0 = unlimited
    active: { type: Boolean, default: true },
    showOnWebsite: { type: Boolean, default: true }
  },
  { timestamps: true }
);

couponSchema.index({ tenant: 1, code: 1 }, { unique: true });

module.exports = mongoose.models.Coupon || mongoose.model('Coupon', couponSchema);