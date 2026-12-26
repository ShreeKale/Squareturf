const mongoose = require('mongoose');

/* One row per booking request that used a coupon. Kept even if the coupon is deleted, so the history stays. */
const redemptionSchema = new mongoose.Schema(
  {
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
    coupon: { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon', required: true, index: true },
    code: { type: String, required: true },
    bookingCode: { type: String, default: '' },
    phone: { type: String, default: '' },
    subtotal: { type: Number, default: 0 },
    discount: { type: Number, default: 0 }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

module.exports = mongoose.models.CouponRedemption || mongoose.model('CouponRedemption', redemptionSchema);