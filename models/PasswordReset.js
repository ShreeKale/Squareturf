/*
 * One pending "forgot password" code per owner. Only a hash of the code is saved.
 * It lives in its own collection, so the User model does not change, and MongoDB removes it by itself
 * a little after it has expired.
 */
const mongoose = require('mongoose');

const passwordResetSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  codeHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  sentAt: { type: Date, default: Date.now },
  attempts: { type: Number, default: 0 }
});

/* Delete the document one hour after the code expires */
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 });

module.exports = mongoose.model('PasswordReset', passwordResetSchema);