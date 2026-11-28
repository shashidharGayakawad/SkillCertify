// Usage: npm run create-admin -- "Admin Name" admin@example.com Password123
// Admins can't self-register; this is the only way to create one.
const mongoose = require('mongoose');
const connectDB = require('../src/config/db');
const User = require('../src/models/User');
const { validateRegister } = require('../src/utils/validators');

(async () => {
  const [name, email, password] = process.argv.slice(2);
  try {
    const data = validateRegister({ name, email, password });
    await connectDB();
    if (await User.exists({ email: data.email })) throw new Error('Email already exists');
    await User.create({ ...data, role: 'admin' });
    console.log(`Admin created: ${data.email}`);
  } catch (err) {
    console.error('Failed:', err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
