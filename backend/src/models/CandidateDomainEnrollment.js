const mongoose = require('mongoose');

// Only records "candidate X chose domain Y". Scores, attempts and progress will live in their own models.
const enrollmentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    domain: { type: mongoose.Schema.Types.ObjectId, ref: 'Domain', required: true },
    selectedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

enrollmentSchema.index({ user: 1, domain: 1 }, { unique: true });

module.exports = mongoose.model('CandidateDomainEnrollment', enrollmentSchema);
