const CandidateProfile = require('../models/CandidateProfile');
const { validateProfileUpdate } = require('../utils/profileValidator');

const toDto = (p) => ({
  college: p.college,
  degree: p.degree,
  branch: p.branch,
  graduationYear: p.graduationYear,
  bio: p.bio,
  skills: p.skills,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

// Atomic upsert: the unique index on `user` guarantees one profile per candidate, even under concurrent requests.
const getOrCreate = (userId) =>
  CandidateProfile.findOneAndUpdate({ user: userId }, { $setOnInsert: { user: userId } }, { upsert: true, new: true });

async function getProfile(userId) {
  return toDto(await getOrCreate(userId));
}

async function updateProfile(userId, body) {
  const update = validateProfileUpdate(body);
  const profile = await CandidateProfile.findOneAndUpdate(
    { user: userId },
    { $set: update, $setOnInsert: { user: userId } },
    { upsert: true, new: true, runValidators: true }
  );
  return toDto(profile);
}

module.exports = { getProfile, updateProfile };
