const mongoose = require('mongoose');
const { generateCertificateId, generateVerificationToken, CERTIFICATE_ID_RE, VERIFICATION_TOKEN_RE } = require('../utils/certificateIds');

const { ObjectId } = mongoose.Schema.Types;
const isInt = (v) => Number.isInteger(v);

// A certificate is a permanent record. Every field is `immutable`, so Mongoose ignores attempts to change it
// through save() or update queries. There are no update/delete APIs.
const certificateSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, immutable: true },
    domain: { type: ObjectId, ref: 'Domain', required: true, immutable: true },
    level: { type: ObjectId, ref: 'Level', required: true, immutable: true },
    assessmentAttempt: { type: ObjectId, ref: 'AssessmentAttempt', required: true, immutable: true }, // the passing attempt that earned it

    certificateId: {
      type: String,
      required: true,
      immutable: true,
      default: generateCertificateId,
      match: [CERTIFICATE_ID_RE, 'Invalid certificate id format'],
    },
    // Secret for public verification. Hidden from every query unless explicitly selected.
    verificationToken: {
      type: String,
      required: true,
      immutable: true,
      select: false,
      default: generateVerificationToken,
      match: [VERIFICATION_TOKEN_RE, 'Invalid verification token format'],
    },

    // Names as they were when the certificate was issued; later renames do not touch these.
    domainNameSnapshot: { type: String, required: true, immutable: true, trim: true, minlength: 1, maxlength: 60 },
    levelNameSnapshot: { type: String, required: true, immutable: true, trim: true, minlength: 1, maxlength: 80 },
    levelNumberSnapshot: { type: Number, required: true, immutable: true, min: 1, validate: { validator: isInt, message: 'levelNumberSnapshot must be an integer' } },

    // Copied from the finalized attempt; never recalculated.
    score: { type: Number, required: true, immutable: true, min: 0, validate: { validator: isInt, message: 'score must be an integer' } },
    percentage: { type: Number, required: true, immutable: true, min: 0, max: 100 },
    correctCount: { type: Number, required: true, immutable: true, min: 0, validate: { validator: isInt, message: 'correctCount must be an integer' } },
    totalQuestions: { type: Number, required: true, immutable: true, min: 1, validate: { validator: isInt, message: 'totalQuestions must be a positive integer' } },

    issuedAt: { type: Date, required: true, immutable: true, default: Date.now },
  },
  { timestamps: true }
);

certificateSchema.index({ user: 1, domain: 1, level: 1 }, { unique: true }); // one certificate per candidate per domain-level
certificateSchema.index({ certificateId: 1 }, { unique: true });
certificateSchema.index({ verificationToken: 1 }, { unique: true });
certificateSchema.index({ assessmentAttempt: 1 }, { unique: true }); // an attempt earns at most one certificate
certificateSchema.index({ user: 1, issuedAt: -1 }); // candidate listing

certificateSchema.pre('validate', function crossFieldChecks() {
  if (this.correctCount > this.totalQuestions) this.invalidate('correctCount', 'correctCount cannot exceed totalQuestions');
  if (this.score > this.totalQuestions) this.invalidate('score', 'score cannot exceed totalQuestions');
});

module.exports = mongoose.model('Certificate', certificateSchema);
