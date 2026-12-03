const mongoose = require('mongoose');
const validator = require('validator');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const userSchema = new mongoose.Schema({
    email: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        validate(value) {
            if (!validator.isEmail(value)) throw new Error('E-mail non valide');
        }
    },
    password: {
        type: String,
        validate(value) {
            if (!validator.isLength(value, { min: 8, max: 80 } )) throw new Error('Password must be between 8 and 80 characters');
        }
    },
    authTokens: [{
        authToken: {
            type: String,
            required: true
        }
    }],
    isAdmin: {
        type: Boolean,
    },
    centers: {
        type: [String],
        required: true
    },
    services : {
        type: [String],
        required: true
    },
    lastName: {
        type: String,
        required: true,
        trim: true
    },
    firstName: {
        type: String,
        required: true,
        trim: true
    },
    percentage: {
        type: Number,
        required: true
    },
    // Deactivated users keep their history (transactions show their name) but cannot log in
    active: {
        type: Boolean,
        default: true
    },
    deactivatedAt: {
        type: Date
    }
});

userSchema.methods.toJSON = function() {
    const user = this.toObject();

    delete user.password;
    delete user.authTokens;

    return user;
}

userSchema.methods.generateAuthTokenAndSaveUser = async function() {
    const token = jwt.sign({ _id: this._id.toString() }, process.env.JWT_SECRET, { expiresIn: '24h' });

    // Drop EXPIRED tokens so the array doesn't grow forever. Only the expiry date is checked, not the
    // signature: production and local development share this database with different JWT secrets, and
    // verifying here deleted the other environment's tokens (logging the user out there).
    // Requests are still fully verified in the authentication middleware.
    const now = Math.floor(Date.now() / 1000);
    this.authTokens = this.authTokens.filter(({ authToken }) => {
        const decoded = jwt.decode(authToken);
        return !!decoded && typeof decoded.exp === 'number' && decoded.exp > now;
    });

    this.authTokens.push({ authToken: token });
    await this.save();
    return token;
}

userSchema.statics.findUser = async(email, password) => {
    const user = await User.findOne({ email });
    if (!user || !user.password || user.active === false) {
        throw new Error('Invalid email or password');
    }

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
        throw new Error('Invalid email or password');
    }

    return user;
}

userSchema.pre('save', async function() {
    if (this.isModified('password')) this.password = await bcrypt.hash(this.password, 8);
});

// Every authenticated request looks the user up by token
userSchema.index({ 'authTokens.authToken': 1 });

const User = mongoose.model('User', userSchema);

module.exports = User;