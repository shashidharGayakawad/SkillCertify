const mongoose = require('mongoose');

const OPTION_COUNT = 4;
const DIFFICULTIES = ['easy', 'medium', 'hard'];

// options: plain array of 4 strings. correctAnswer: index (0-3) into that array.
// An index can't drift out of sync with option text, and options can be shuffled later by tracking positions.
const questionSchema = new mongoose.Schema(
  {
    domain: { type: mongoose.Schema.Types.ObjectId, ref: 'Domain', required: true },
    level: { type: mongoose.Schema.Types.ObjectId, ref: 'Level', required: true },
    questionText: { type: String, required: true, trim: true, minlength: 5, maxlength: 1000 },
    options: {
      type: [{ type: String, trim: true, maxlength: 300 }],
      validate: [
        {
          validator: (v) => Array.isArray(v) && v.length === OPTION_COUNT && v.every((o) => typeof o === 'string' && o.length > 0),
          message: `Exactly ${OPTION_COUNT} non-empty options are required`,
        },
        {
          validator: (v) => new Set(v.map((o) => o.toLowerCase())).size === v.length,
          message: 'Options must be unique',
        },
      ],
    },
    // Hidden from every query unless explicitly requested with .select('+correctAnswer +explanation').
    correctAnswer: {
      type: Number,
      required: true,
      select: false,
      validate: {
        validator: (v) => Number.isInteger(v) && v >= 0 && v < OPTION_COUNT,
        message: `correctAnswer must be an option index from 0 to ${OPTION_COUNT - 1}`,
      },
    },
    explanation: { type: String, trim: true, maxlength: 1000, default: '', select: false },
    difficulty: { type: String, enum: DIFFICULTIES, default: 'medium' },
    source: { type: String, enum: ['manual', 'ai'], default: 'manual' }, // room for AI-generated questions later
    isActive: { type: Boolean, default: true },
    // Phase 9: set (atomically) the first time an assessment reserves this question. From then on its CONTENT
    // (questionText, options, correctAnswer) can never change, so one question id always means one question in
    // history; explanation, difficulty and isActive stay editable. Never cleared. null = never reserved.
    contentLockedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

questionSchema.index({ level: 1, questionText: 1 }, { unique: true });
questionSchema.index({ level: 1, isActive: 1, difficulty: 1 }); // future assessment question selection

// Integrity: the level must exist and belong to the stated domain.
questionSchema.pre('validate', async function checkLevelBelongsToDomain() {
  if (!this.isNew && !this.isModified('level') && !this.isModified('domain')) return;
  const level = await mongoose.model('Level').findById(this.level).select('domain');
  if (!level) return this.invalidate('level', 'Level does not exist');
  if (String(level.domain) !== String(this.domain)) this.invalidate('level', 'Level does not belong to the given domain');
});

module.exports = mongoose.model('Question', questionSchema);
module.exports.DIFFICULTIES = DIFFICULTIES;
module.exports.OPTION_COUNT = OPTION_COUNT;
