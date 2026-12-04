const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;
const OPTION_COUNT = 4;
const STATUSES = ['in-progress', 'submitted', 'expired'];

const isInt = (v) => Number.isInteger(v);
const hasNoDuplicates = (ids) => new Set(ids.map((x) => String(x.questionId))).size === ids.length;
const optionIndex = { type: Number, min: 0, max: OPTION_COUNT - 1, validate: { validator: (v) => v === null || v === undefined || isInt(v), message: 'must be an integer' } };

// Frozen copy of the settings in force when the attempt started.
const configSnapshotSchema = new mongoose.Schema(
  {
    passPercentage: { type: Number, required: true, min: 0, max: 100 },
    questionCount: { type: Number, required: true, min: 1, validate: { validator: isInt, message: 'questionCount must be an integer' } },
    durationMinutes: { type: Number, required: true, min: 1 },
    negativeMarking: { type: Boolean, required: true },
    randomizeQuestions: { type: Boolean, required: true },
    randomizeOptions: { type: Boolean, required: true },
  },
  { _id: false }
);

// Copy of a question as the candidate saw it (options already in displayed order).
const questionSnapshotSchema = new mongoose.Schema(
  {
    questionId: { type: ObjectId, ref: 'Question', required: true },
    questionText: { type: String, required: true, trim: true, minlength: 1 },
    options: {
      type: [{ type: String, trim: true }],
      validate: {
        validator: (v) => Array.isArray(v) && v.length === OPTION_COUNT && v.every((o) => typeof o === 'string' && o.length > 0),
        message: `Exactly ${OPTION_COUNT} non-empty options are required`,
      },
    },
    // INTERNAL: index into the displayed options. Hidden from queries by default; never send to candidates.
    correctOptionIndex: { ...optionIndex, required: true, select: false },
  },
  { _id: false }
);

const answerSchema = new mongoose.Schema(
  {
    questionId: { type: ObjectId, ref: 'Question', required: true },
    selectedOptionIndex: { ...optionIndex, default: null }, // null = explicitly unanswered
    answeredAt: { type: Date },
  },
  { _id: false }
);

// Every attempt is kept forever (no TTL index, nothing deletes these). Scoring/pass logic lives in the service layer.
const attemptSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    domain: { type: ObjectId, ref: 'Domain', required: true },
    level: { type: ObjectId, ref: 'Level', required: true },
    attemptNumber: { type: Number, required: true, min: 1, validate: { validator: isInt, message: 'attemptNumber must be a positive integer' } },
    status: { type: String, enum: STATUSES, default: 'in-progress', required: true },
    startedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    submittedAt: { type: Date },
    totalQuestions: { type: Number, required: true, min: 1, validate: { validator: isInt, message: 'totalQuestions must be a positive integer' } },
    correctCount: { type: Number, default: 0, min: 0, validate: { validator: isInt, message: 'correctCount must be an integer' } },
    score: { type: Number, default: 0, min: 0, validate: { validator: isInt, message: 'score must be an integer' } },
    percentage: { type: Number, default: 0, min: 0, max: 100 },
    passed: { type: Boolean, default: false },
    configSnapshot: { type: configSnapshotSchema, required: true },
    questions: {
      type: [questionSnapshotSchema],
      validate: [
        { validator: (v) => v.length > 0, message: 'An attempt needs at least one question' },
        { validator: hasNoDuplicates, message: 'questions must not contain duplicate question IDs' },
      ],
    },
    // Bumped on every answer save; lets finalization detect (and retry after) a concurrent save. Internal only.
    answersRevision: { type: Number, default: 0, min: 0 },
    answers: {
      type: [answerSchema],
      default: [],
      validate: { validator: hasNoDuplicates, message: 'answers must not contain duplicate question IDs' },
    },
  },
  { timestamps: true }
);

// Cross-field rules.
attemptSchema.pre('validate', function crossFieldChecks() {
  if (this.startedAt && this.expiresAt && this.expiresAt <= this.startedAt) this.invalidate('expiresAt', 'expiresAt must be later than startedAt');
  if (this.submittedAt && this.startedAt && this.submittedAt < this.startedAt) this.invalidate('submittedAt', 'submittedAt must not precede startedAt');
  if (this.status === 'submitted' && !this.submittedAt) this.invalidate('submittedAt', 'A submitted attempt requires submittedAt');
  if (this.status === 'in-progress' && this.submittedAt) this.invalidate('submittedAt', 'An in-progress attempt cannot have submittedAt');
  if (this.correctCount > this.totalQuestions) this.invalidate('correctCount', 'correctCount cannot exceed totalQuestions');

  if (this.isModified('questions') || this.isModified('totalQuestions') || this.isNew) {
    if (this.questions?.length && this.totalQuestions && this.questions.length !== this.totalQuestions) {
      this.invalidate('totalQuestions', 'totalQuestions must equal the number of question snapshots');
    }
  }
  // Answers must refer to questions in this attempt. (Skipped when the snapshot wasn't loaded.)
  if (this.questions?.length && this.answers?.length) {
    const ids = new Set(this.questions.map((q) => String(q.questionId)));
    if (this.answers.some((a) => !ids.has(String(a.questionId)))) this.invalidate('answers', 'answers must refer to questions in this attempt');
  }
});

// Only in-progress attempts count as "active"; submitted/expired are history.
attemptSchema.virtual('isActive').get(function isActive() {
  return this.status === 'in-progress';
});

// Sequential numbering per candidate+level. Doesn't limit how many attempts exist, so retakes are unaffected.
attemptSchema.index({ user: 1, domain: 1, level: 1, attemptNumber: 1 }, { unique: true });
// At most one in-progress attempt per candidate per level (submitted/expired attempts are not restricted).
attemptSchema.index({ user: 1, domain: 1, level: 1 }, { unique: true, partialFilterExpression: { status: 'in-progress' }, name: 'one_active_attempt_per_level' });
attemptSchema.index({ user: 1, status: 1 });
attemptSchema.index({ status: 1, expiresAt: 1 }); // finding overdue in-progress attempts
// Domain-score rebuilds: candidates with a passing attempt in one domain. Partial (passing attempts only), so queries
// must include `passed: true` to use it.
attemptSchema.index({ domain: 1, user: 1 }, { partialFilterExpression: { passed: true }, name: 'passing_attempts_by_domain' });

module.exports = mongoose.model('AssessmentAttempt', attemptSchema);
module.exports.STATUSES = STATUSES;
