const mongoose = require('mongoose');
const slugify = require('../utils/slugify');

const domainSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 60 },
    slug: { type: String, unique: true, lowercase: true, trim: true }, // derived from name; the duplicate guard
    description: { type: String, trim: true, maxlength: 500, default: '' },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

domainSchema.pre('validate', function setSlug() {
  if (this.isModified('name') || !this.slug) this.slug = slugify(this.name);
  if (!this.slug) this.invalidate('name', 'Name must contain letters or numbers');
});

module.exports = mongoose.model('Domain', domainSchema);
