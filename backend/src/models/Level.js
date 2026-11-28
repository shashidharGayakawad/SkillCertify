const mongoose = require('mongoose');

const levelSchema = new mongoose.Schema(
  {
    domain: { type: mongoose.Schema.Types.ObjectId, ref: 'Domain', required: true },
    levelNumber: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: 'levelNumber must be an integer' },
    },
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Each domain has its own 1..N track; the same number may exist in other domains.
levelSchema.index({ domain: 1, levelNumber: 1 }, { unique: true });

levelSchema.pre('validate', async function checkDomainExists() {
  if (!this.isNew && !this.isModified('domain')) return;
  if (!(await mongoose.model('Domain').exists({ _id: this.domain }))) {
    this.invalidate('domain', 'Domain does not exist');
  }
});

module.exports = mongoose.model('Level', levelSchema);
