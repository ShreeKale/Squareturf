const mongoose = require('mongoose');

/* Running numbers. Each document is one counter: "turf" (turf numbers) or "b:<turf>:<DDMMYY>" (bookings of a day). */
const counterSchema = new mongoose.Schema({
  _id: { type: String },
  seq: { type: Number, default: 0 }
});

module.exports = mongoose.model('Counter', counterSchema);