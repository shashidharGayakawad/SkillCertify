const mongoose = require('mongoose');

const candidateProfileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    college: { type: String, trim: true, maxlength: 120, default: '' },
    degree: { type: String, trim: true, maxlength: 80, default: '' },
    branch: { type: String, trim: true, maxlength: 80, default: '' },
    graduationYear: { type: Number, default: null },
    bio: { type: String, trim: true, maxlength: 500, default: '' },
    skills: { type: [String], default: [] },
  },
  { timestamps: true }
);

module.exports = mongoose.model('CandidateProfile', candidateProfileSchema);
