const mongoose = require('mongoose');

// One record per candidate per domain. Written only by assessment logic (later phase), never by attempt creation.
const progressSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    domain: { type: mongoose.Schema.Types.ObjectId, ref: 'Domain', required: true },
    highestClearedLevel: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: 'highestClearedLevel must be an integer' },
    },
    completedLevels: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Level' }],
      default: [],
      validate: {
        validator: (ids) => new Set(ids.map(String)).size === ids.length,
        message: 'completedLevels must not contain duplicates',
      },
    },
  },
  { timestamps: true }
);

progressSchema.index({ user: 1, domain: 1 }, { unique: true });

module.exports = mongoose.model('CandidateDomainProgress', progressSchema);
